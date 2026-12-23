import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  McpServerAdapter,
  riskToAnnotations,
  formatResult,
  filterMemories,
  jsonSchemaToZodShape,
  StaticTokenVerifier,
} from "../index.js";
import type { MotebitServerDeps, McpServerConfig, InboundCredentialVerifier } from "../index.js";
import { RiskLevel } from "@motebit/sdk";
import type { ToolResult, ToolDefinition } from "@motebit/sdk";

// === Mock MCP SDK ===

type ToolHandler = (...args: unknown[]) => Promise<unknown>;
type ResourceHandler = () => Promise<unknown>;
type PromptHandler = (args: Record<string, string>) => unknown;

interface MockRegistrations {
  tools: Map<string, { handler: ToolHandler; args: unknown[] }>;
  resources: Map<string, { handler: ResourceHandler }>;
  prompts: Map<string, { handler: PromptHandler }>;
}

let registrations: MockRegistrations;

const mockServerConnect = vi.fn();
const mockServerClose = vi.fn();

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: vi.fn().mockImplementation(function () {
    registrations = {
      tools: new Map(),
      resources: new Map(),
      prompts: new Map(),
    };
    return {
      connect: mockServerConnect,
      close: mockServerClose,
      tool: vi.fn((...args: unknown[]) => {
        // McpServer.tool() has multiple overloads:
        // tool(name, description, zodShape, annotations, handler)
        // tool(name, description, annotations, handler)
        const name = args[0] as string;
        const handler = args[args.length - 1] as ToolHandler;
        registrations.tools.set(name, { handler, args: args.slice(1, -1) });
      }),
      resource: vi.fn((...args: unknown[]) => {
        // resource(name, uri, handler)
        const name = args[0] as string;
        const handler = args[args.length - 1] as ResourceHandler;
        registrations.resources.set(name, { handler });
      }),
      prompt: vi.fn((...args: unknown[]) => {
        // prompt(name, description, schema?, handler)
        const name = args[0] as string;
        const handler = args[args.length - 1] as PromptHandler;
        registrations.prompts.set(name, { handler });
      }),
    };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
  isInitializeRequest: vi.fn(() => false),
}));

// --- Helpers ---

function makeDeps(overrides?: Partial<MotebitServerDeps>): MotebitServerDeps {
  return {
    motebitId: "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
    publicKeyHex: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    listTools: () => [],
    filterTools: (tools) => tools,
    validateTool: () => ({ allowed: true, requiresApproval: false }),
    executeTool: async () => ({ ok: true, data: "result" }),
    getState: () => ({ attention: 0.5, processing: 0.1 }),
    getMemories: async () => [],
    logToolCall: () => {},
    ...overrides,
  };
}

function makeConfig(overrides?: Partial<McpServerConfig>): McpServerConfig {
  return {
    transport: "stdio",
    ...overrides,
  };
}

function toolDef(name: string, overrides?: Partial<ToolDefinition>): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object", properties: {} },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ============================================================
// Pure function tests (existing coverage preserved)
// ============================================================

describe("McpServerAdapter — constructor", () => {
  it("constructs with valid config and deps", () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    expect(adapter).toBeDefined();
  });
});

describe("riskToAnnotations", () => {
  it("maps R0_READ to readOnlyHint + idempotentHint", () => {
    const result = riskToAnnotations({ risk: RiskLevel.R0_READ });
    expect(result).toEqual({ readOnlyHint: true, idempotentHint: true });
  });

  it("maps R1_DRAFT to idempotentHint only", () => {
    const result = riskToAnnotations({ risk: RiskLevel.R1_DRAFT });
    expect(result).toEqual({ idempotentHint: true });
  });

  it("maps R2_WRITE to destructiveHint", () => {
    const result = riskToAnnotations({ risk: RiskLevel.R2_WRITE });
    expect(result).toEqual({ destructiveHint: true });
  });

  it("maps R3_EXECUTE to destructiveHint", () => {
    const result = riskToAnnotations({ risk: RiskLevel.R3_EXECUTE });
    expect(result).toEqual({ destructiveHint: true });
  });

  it("maps R4_MONEY to destructiveHint", () => {
    const result = riskToAnnotations({ risk: RiskLevel.R4_MONEY });
    expect(result).toEqual({ destructiveHint: true });
  });

  it("returns empty for undefined riskHint", () => {
    expect(riskToAnnotations(undefined)).toEqual({});
  });

  it("returns empty for riskHint without risk field", () => {
    expect(riskToAnnotations({})).toEqual({});
  });
});

describe("formatResult", () => {
  it("includes motebit ID and key fingerprint", () => {
    const result: ToolResult = { ok: true, data: "hello world" };
    const formatted = formatResult(
      result,
      "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
      "0123456789abcdef0123456789abcdef",
    );
    expect(formatted).toContain("hello world");
    expect(formatted).toContain("[motebit:a1b2c3d4 key:0123456789abcdef]");
  });

  it("handles object data by JSON-stringifying", () => {
    const result: ToolResult = { ok: true, data: { count: 42 } };
    const formatted = formatResult(result, "abcdef01", "deadbeef");
    expect(formatted).toContain('{"count":42}');
  });

  it("shows error message when ok is false", () => {
    const result: ToolResult = { ok: false, error: "something failed" };
    const formatted = formatResult(result, "abcdef01", "deadbeef");
    expect(formatted).toContain("something failed");
  });

  it("shows 'none' when publicKeyHex is undefined", () => {
    const result: ToolResult = { ok: true, data: "test" };
    const formatted = formatResult(result, "abcdef01", undefined);
    expect(formatted).toContain("key:none");
  });

  it("shows 'no data' when ok is false and no error", () => {
    const result: ToolResult = { ok: false };
    const formatted = formatResult(result, "abcdef01");
    expect(formatted).toContain("no data");
  });

  it("uses string data directly without JSON.stringify", () => {
    const result: ToolResult = { ok: true, data: "raw string data" };
    const formatted = formatResult(result, "abcdef01");
    expect(formatted).toContain("raw string data");
    expect(formatted).not.toContain('"raw string data"'); // no extra quotes
  });
});

describe("filterMemories", () => {
  it("excludes personal, medical, financial, and secret sensitivities", () => {
    const memories = [
      { content: "a", confidence: 0.9, sensitivity: "none", created_at: 1 },
      { content: "b", confidence: 0.8, sensitivity: "medical", created_at: 2 },
      { content: "c", confidence: 0.7, sensitivity: "financial", created_at: 3 },
      { content: "d", confidence: 0.6, sensitivity: "secret", created_at: 4 },
      { content: "e", confidence: 0.5, sensitivity: "personal", created_at: 5 },
    ];
    const result = filterMemories(memories, 50);
    expect(result).toHaveLength(1);
    expect(result.map((m) => m.content)).toEqual(["a"]);
  });

  it("caps at the specified limit", () => {
    const memories = Array.from({ length: 10 }, (_, i) => ({
      content: `mem-${i}`,
      confidence: 0.9,
      sensitivity: "none",
      created_at: i,
    }));
    const result = filterMemories(memories, 3);
    expect(result).toHaveLength(3);
  });

  it("strips sensitivity field from output", () => {
    const memories = [{ content: "a", confidence: 0.9, sensitivity: "none", created_at: 1 }];
    const result = filterMemories(memories, 50);
    expect(result[0]).toEqual({ content: "a", confidence: 0.9, created_at: 1 });
    expect("sensitivity" in result[0]!).toBe(false);
  });

  it("filters then limits (not limit then filter)", () => {
    // 3 "none" and 2 "secret" — limit 2 should give 2 "none" memories
    const memories = [
      { content: "n1", confidence: 0.9, sensitivity: "none", created_at: 1 },
      { content: "s1", confidence: 0.9, sensitivity: "secret", created_at: 2 },
      { content: "n2", confidence: 0.9, sensitivity: "none", created_at: 3 },
      { content: "s2", confidence: 0.9, sensitivity: "secret", created_at: 4 },
      { content: "n3", confidence: 0.9, sensitivity: "none", created_at: 5 },
    ];
    const result = filterMemories(memories, 2);
    expect(result).toHaveLength(2);
    expect(result.map((m) => m.content)).toEqual(["n1", "n2"]);
  });

  it("returns empty array when all memories are sensitive", () => {
    const memories = [
      { content: "a", confidence: 0.9, sensitivity: "medical", created_at: 1 },
      { content: "b", confidence: 0.9, sensitivity: "financial", created_at: 2 },
    ];
    const result = filterMemories(memories, 50);
    expect(result).toEqual([]);
  });
});

describe("jsonSchemaToZodShape", () => {
  it("converts string properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    });
    expect(shape).toHaveProperty("name");
    const parsed = shape["name"]!.safeParse("hello");
    expect(parsed.success).toBe(true);
  });

  it("converts number properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    });
    const parsed = shape["count"]!.safeParse(42);
    expect(parsed.success).toBe(true);
  });

  it("converts integer properties to number", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { count: { type: "integer" } },
      required: ["count"],
    });
    const parsed = shape["count"]!.safeParse(42);
    expect(parsed.success).toBe(true);
  });

  it("converts boolean properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { flag: { type: "boolean" } },
      required: ["flag"],
    });
    expect(shape["flag"]!.safeParse(true).success).toBe(true);
    expect(shape["flag"]!.safeParse("not-bool").success).toBe(false);
  });

  it("makes non-required properties optional", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { opt: { type: "string" } },
    });
    const parsed = shape["opt"]!.safeParse(undefined);
    expect(parsed.success).toBe(true);
  });

  it("returns empty shape for schema with no properties", () => {
    const shape = jsonSchemaToZodShape({ type: "object" });
    expect(Object.keys(shape)).toHaveLength(0);
  });

  it("falls back to z.unknown() for unsupported types", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { data: { type: "array" } },
      required: ["data"],
    });
    // z.unknown() accepts anything
    expect(shape["data"]!.safeParse([1, 2, 3]).success).toBe(true);
    expect(shape["data"]!.safeParse("anything").success).toBe(true);
  });

  it("preserves description from schema properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: { name: { type: "string", description: "The user name" } },
      required: ["name"],
    });
    expect(shape["name"]!.description).toBe("The user name");
  });

  it("handles multiple properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "integer" },
        active: { type: "boolean" },
      },
      required: ["name", "age"],
    });
    expect(Object.keys(shape)).toHaveLength(3);
    expect(shape["name"]!.safeParse("test").success).toBe(true);
    expect(shape["age"]!.safeParse(25).success).toBe(true);
    expect(shape["active"]!.safeParse(undefined).success).toBe(true); // optional
  });
});

// ============================================================
// McpServerAdapter — start/stop lifecycle
// ============================================================

describe("McpServerAdapter — lifecycle", () => {
  it("connects with stdio transport on start()", async () => {
    const adapter = new McpServerAdapter(makeConfig({ transport: "stdio" }), makeDeps());
    await adapter.start();
    expect(mockServerConnect).toHaveBeenCalledTimes(1);
  });

  it("calls server.close() on stop()", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();
    await adapter.stop();
    expect(mockServerClose).toHaveBeenCalledTimes(1);
  });

  it("constructs without error using custom name and version", () => {
    const adapter = new McpServerAdapter(
      makeConfig({ name: "my-mote", version: "2.0.0" }),
      makeDeps(),
    );
    expect(adapter).toBeDefined();
  });
});

// ============================================================
// McpServerAdapter — tool registration
// ============================================================

describe("McpServerAdapter — tool registration", () => {
  it("registers visible tools on start()", async () => {
    const tools: ToolDefinition[] = [
      toolDef("search", {
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      }),
      toolDef("status"),
    ];
    const deps = makeDeps({
      listTools: () => tools,
      filterTools: (t) => t,
    });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("search")).toBe(true);
    expect(registrations.tools.has("status")).toBe(true);
  });

  it("only registers tools that pass filterTools", async () => {
    const tools: ToolDefinition[] = [toolDef("allowed"), toolDef("denied")];
    const deps = makeDeps({
      listTools: () => tools,
      filterTools: (t) => t.filter((td) => td.name === "allowed"),
    });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("allowed")).toBe(true);
    expect(registrations.tools.has("denied")).toBe(false);
  });

  it("registers tools with args using zodShape", async () => {
    const tools: ToolDefinition[] = [
      toolDef("with-args", {
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
      }),
    ];
    const deps = makeDeps({ listTools: () => tools });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    // Tool with args: description + zodShape (annotations omitted when empty)
    const entry = registrations.tools.get("with-args")!;
    expect(entry.args.length).toBeGreaterThanOrEqual(2);
  });

  it("registers tools without args (no zodShape)", async () => {
    const tools: ToolDefinition[] = [
      toolDef("no-args", { inputSchema: { type: "object", properties: {} } }),
    ];
    const deps = makeDeps({ listTools: () => tools });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    // Tool without args skips zodShape and empty annotations — just description + handler
    const entry = registrations.tools.get("no-args")!;
    expect(entry.args.length).toBe(1);
  });
});

// ============================================================
// McpServerAdapter — handleToolCall (via registered handler)
// ============================================================

describe("McpServerAdapter — tool execution", () => {
  async function startWithTool(tool: ToolDefinition, deps: Partial<MotebitServerDeps> = {}) {
    const fullDeps = makeDeps({
      listTools: () => [tool],
      ...deps,
    });
    const adapter = new McpServerAdapter(makeConfig(), fullDeps);
    await adapter.start();
    return registrations.tools.get(tool.name)!.handler;
  }

  it("executes tool and returns formatted result", async () => {
    const handler = await startWithTool(toolDef("run"), {
      executeTool: async () => ({ ok: true, data: "executed!" }),
    });

    const result = (await handler({})) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.text).toContain("executed!");
    expect(result.content[0]!.text).toContain("[motebit:");
  });

  it("includes identity tag in result", async () => {
    const handler = await startWithTool(toolDef("run"), {
      motebitId: "test-id-1234",
      publicKeyHex: "aabbccdd11223344",
      executeTool: async () => ({ ok: true, data: "ok" }),
    });

    const result = (await handler({})) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toContain("[motebit:test-id- key:aabbccdd11223344]");
  });

  it("logs tool call to audit", async () => {
    const logToolCall = vi.fn();
    const handler = await startWithTool(toolDef("audited"), {
      executeTool: async () => ({ ok: true, data: "done" }),
      logToolCall,
    });

    await handler({});

    expect(logToolCall).toHaveBeenCalledTimes(1);
    expect(logToolCall).toHaveBeenCalledWith("audited", {}, { ok: true, data: "done" });
  });

  it("returns policy denial with reason", async () => {
    const handler = await startWithTool(toolDef("denied"), {
      validateTool: () => ({
        allowed: false,
        requiresApproval: false,
        reason: "too risky",
      }),
    });

    const result = (await handler({})) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Policy denied");
    expect(result.content[0]!.text).toContain("too risky");
  });

  it("returns default denial message when no reason", async () => {
    const handler = await startWithTool(toolDef("denied"), {
      validateTool: () => ({ allowed: false, requiresApproval: false }),
    });

    const result = (await handler({})) as { content: Array<{ text: string }> };
    expect(result.content[0]!.text).toContain("tool not allowed by governance policy");
  });

  it("returns approval-required message", async () => {
    const handler = await startWithTool(toolDef("needs-approval"), {
      validateTool: () => ({
        allowed: false,
        requiresApproval: true,
      }),
    });

    const result = (await handler({})) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("requires approval");
    expect(result.content[0]!.text).toContain("needs-approval");
  });

  it("does not audit denied tool calls", async () => {
    const logToolCall = vi.fn();
    const handler = await startWithTool(toolDef("denied"), {
      validateTool: () => ({ allowed: false, requiresApproval: false }),
      logToolCall,
    });

    await handler({});
    expect(logToolCall).not.toHaveBeenCalled();
  });

  it("does not audit approval-required tool calls", async () => {
    const logToolCall = vi.fn();
    const handler = await startWithTool(toolDef("needs-approval"), {
      validateTool: () => ({ allowed: false, requiresApproval: true }),
      logToolCall,
    });

    await handler({});
    expect(logToolCall).not.toHaveBeenCalled();
  });

  it("does not execute tool when denied", async () => {
    const executeTool = vi.fn();
    const handler = await startWithTool(toolDef("denied"), {
      validateTool: () => ({ allowed: false, requiresApproval: false }),
      executeTool,
    });

    await handler({});
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("passes isError=true when tool result is not ok", async () => {
    const handler = await startWithTool(toolDef("fail"), {
      executeTool: async () => ({ ok: false, error: "boom" }),
    });

    const result = (await handler({})) as { isError?: boolean };
    expect(result.isError).toBe(true);
  });

  it("passes isError=false when tool result is ok", async () => {
    const handler = await startWithTool(toolDef("ok"), {
      executeTool: async () => ({ ok: true, data: "good" }),
    });

    const result = (await handler({})) as { isError?: boolean };
    expect(result.isError).toBe(false);
  });

  it("passes args through to executeTool and validateTool", async () => {
    const executeTool = vi.fn(async () => ({ ok: true, data: "ok" }));
    const validateTool = vi.fn(() => ({ allowed: true, requiresApproval: false }));
    const tool = toolDef("with-args", {
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    });

    const handler = await startWithTool(tool, { executeTool, validateTool });
    await handler({ city: "Paris" });

    expect(validateTool).toHaveBeenCalledWith(tool, { city: "Paris" }, undefined);
    // Third argument: the request's caller — none on stdio (#880). Fourth: the
    // served principal — the stdio host is the owner (#943, A0).
    expect(executeTool).toHaveBeenCalledWith("with-args", { city: "Paris" }, undefined, "owner");
  });
});

// ============================================================
// McpServerAdapter — resource registration
// ============================================================

describe("McpServerAdapter — resources", () => {
  it("always registers identity resource", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();
    expect(registrations.resources.has("identity")).toBe(true);
  });

  it("identity resource returns motebitId and publicKey", async () => {
    const deps = makeDeps({
      motebitId: "test-mote-1234",
      publicKeyHex: "deadbeef",
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.resources.get("identity")!.handler;
    const result = (await handler()) as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };

    expect(result.contents).toHaveLength(1);
    const parsed = JSON.parse(result.contents[0]!.text) as Record<string, unknown>;
    expect(parsed.motebit_id).toBe("test-mote-1234");
    expect(parsed.public_key).toBe("deadbeef");
  });

  it("identity resource returns null publicKey when not provided", async () => {
    const deps = makeDeps({ publicKeyHex: undefined });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.resources.get("identity")!.handler;
    const result = (await handler()) as {
      contents: Array<{ text: string }>;
    };

    const parsed = JSON.parse(result.contents[0]!.text) as Record<string, unknown>;
    expect(parsed.public_key).toBeNull();
  });

  it("registers state resource by default", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();
    expect(registrations.resources.has("state")).toBe(true);
  });

  it("state resource returns current state", async () => {
    const deps = makeDeps({
      getState: () => ({ attention: 0.8, processing: 0.3, curiosity: 0.5 }),
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.resources.get("state")!.handler;
    const result = (await handler()) as { contents: Array<{ text: string }> };

    const parsed = JSON.parse(result.contents[0]!.text) as Record<string, unknown>;
    expect(parsed.attention).toBe(0.8);
    expect(parsed.processing).toBe(0.3);
    expect(parsed.curiosity).toBe(0.5);
  });

  it("does NOT register state resource when exposeState is false", async () => {
    const adapter = new McpServerAdapter(makeConfig({ exposeState: false }), makeDeps());
    await adapter.start();
    expect(registrations.resources.has("state")).toBe(false);
  });

  it("registers memories resource by default", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();
    expect(registrations.resources.has("memories")).toBe(true);
  });

  it("memories resource returns privacy-filtered memories", async () => {
    const deps = makeDeps({
      getMemories: async () => [
        { content: "public", confidence: 0.9, sensitivity: "none", created_at: 1 },
        { content: "private", confidence: 0.8, sensitivity: "medical", created_at: 2 },
        { content: "also-private", confidence: 0.7, sensitivity: "personal", created_at: 3 },
      ],
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.resources.get("memories")!.handler;
    const result = (await handler()) as { contents: Array<{ text: string }> };

    const parsed = JSON.parse(result.contents[0]!.text) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.content).toBe("public");
    // sensitivity field should be stripped
    expect(parsed[0]).not.toHaveProperty("sensitivity");
  });

  it("does NOT register memories resource when exposeMemories is false", async () => {
    const adapter = new McpServerAdapter(makeConfig({ exposeMemories: false }), makeDeps());
    await adapter.start();
    expect(registrations.resources.has("memories")).toBe(false);
  });
});

// ============================================================
// McpServerAdapter — prompt registration
// ============================================================

describe("McpServerAdapter — prompts", () => {
  it("registers chat, recall, and reflect prompts", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.prompts.has("chat")).toBe(true);
    expect(registrations.prompts.has("recall")).toBe(true);
    expect(registrations.prompts.has("reflect")).toBe(true);
  });

  it("chat prompt returns user message", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    const handler = registrations.prompts.get("chat")!.handler;
    const result = handler({ message: "Hello motebit!" }) as {
      messages: Array<{ role: string; content: { type: string; text: string } }>;
    };

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]!.role).toBe("user");
    expect(result.messages[0]!.content.text).toBe("Hello motebit!");
  });

  it("recall prompt includes query text", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    const handler = registrations.prompts.get("recall")!.handler;
    const result = handler({ query: "previous conversations" }) as {
      messages: Array<{ content: { text: string } }>;
    };

    expect(result.messages[0]!.content.text).toContain("previous conversations");
  });

  it("recall prompt includes limit when provided", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    const handler = registrations.prompts.get("recall")!.handler;
    const result = handler({ query: "test", limit: "5" }) as {
      messages: Array<{ content: { text: string } }>;
    };

    expect(result.messages[0]!.content.text).toContain("(limit: 5)");
  });

  it("recall prompt omits limit text when not provided", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    const handler = registrations.prompts.get("recall")!.handler;
    const result = handler({ query: "test" }) as {
      messages: Array<{ content: { text: string } }>;
    };

    expect(result.messages[0]!.content.text).not.toContain("limit");
  });

  it("reflect prompt returns reflection instruction", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    const handler = registrations.prompts.get("reflect")!.handler;
    const result = handler({}) as {
      messages: Array<{ content: { text: string } }>;
    };

    expect(result.messages[0]!.content.text).toContain("reflect");
  });
});

// ============================================================
// McpServerAdapter — HTTP transport
// ============================================================

describe("McpServerAdapter — HTTP transport", () => {
  it("stop() handles absence of httpServer gracefully", async () => {
    // Start with stdio — no httpServer created
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();
    await adapter.stop();
    // No error means httpServer?.close() path was safely skipped
  });
});

// ============================================================
// Integration: full tool execution pipeline
// ============================================================

describe("McpServerAdapter — integration", () => {
  it("end-to-end: register tool → policy check → execute → audit → format", async () => {
    const logToolCall = vi.fn();
    const executeTool = vi.fn(async () => ({ ok: true, data: "42" }));
    const validateTool = vi.fn(() => ({ allowed: true, requiresApproval: false }));

    const tool = toolDef("calculator", {
      inputSchema: {
        type: "object",
        properties: { expression: { type: "string" } },
        required: ["expression"],
      },
    });

    const deps = makeDeps({
      motebitId: "calc-mote-id",
      publicKeyHex: "aabbccddeeff0011",
      listTools: () => [tool],
      filterTools: (t) => t,
      validateTool,
      executeTool,
      logToolCall,
    });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    // Invoke the registered handler
    const handler = registrations.tools.get("calculator")!.handler;
    const result = (await handler({ expression: "6*7" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    // 1. Policy was checked (caller is undefined when no motebit auth)
    expect(validateTool).toHaveBeenCalledWith(tool, { expression: "6*7" }, undefined);

    // 2. Tool was executed
    expect(executeTool).toHaveBeenCalledWith(
      "calculator",
      { expression: "6*7" },
      undefined,
      "owner",
    );

    // 3. Audit was logged
    expect(logToolCall).toHaveBeenCalledWith(
      "calculator",
      { expression: "6*7" },
      { ok: true, data: "42" },
    );

    // 4. Result is formatted with identity
    expect(result.isError).toBe(false);
    expect(result.content[0]!.text).toContain("42");
    expect(result.content[0]!.text).toContain("[motebit:calc-mot key:aabbccddeeff0011]");
  });

  it("all three resources registered with correct URIs", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.resources.size).toBe(3);
    expect(registrations.resources.has("identity")).toBe(true);
    expect(registrations.resources.has("state")).toBe(true);
    expect(registrations.resources.has("memories")).toBe(true);
  });

  it("only identity resource when both state and memories disabled", async () => {
    const adapter = new McpServerAdapter(
      makeConfig({ exposeState: false, exposeMemories: false }),
      makeDeps(),
    );
    await adapter.start();

    expect(registrations.resources.size).toBe(1);
    expect(registrations.resources.has("identity")).toBe(true);
  });
});

// ============================================================
// McpServerAdapter — synthetic tool registration
// ============================================================

describe("McpServerAdapter — synthetic tools", () => {
  it("always registers motebit_identity and motebit_tools", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.tools.has("motebit_identity")).toBe(true);
    expect(registrations.tools.has("motebit_tools")).toBe(true);
  });

  it("does NOT register motebit_query when sendMessage is absent", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.tools.has("motebit_query")).toBe(false);
  });

  it("registers motebit_query when sendMessage is provided", async () => {
    const deps = makeDeps({
      sendMessage: async () => ({ response: "hello", memoriesFormed: 0 }),
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("motebit_query")).toBe(true);
  });

  it("does NOT register motebit_remember when storeMemory is absent", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.tools.has("motebit_remember")).toBe(false);
  });

  it("registers motebit_remember when storeMemory is provided", async () => {
    const deps = makeDeps({
      storeMemory: async () => ({ ok: true as const, node_id: "n1" }),
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("motebit_remember")).toBe(true);
  });

  it("does NOT register motebit_recall when queryMemories is absent", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.tools.has("motebit_recall")).toBe(false);
  });

  it("registers motebit_recall when queryMemories is provided", async () => {
    const deps = makeDeps({
      queryMemories: async () => [],
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("motebit_recall")).toBe(true);
  });

  it("does NOT register motebit_task when handleAgentTask is absent", async () => {
    const adapter = new McpServerAdapter(makeConfig(), makeDeps());
    await adapter.start();

    expect(registrations.tools.has("motebit_task")).toBe(false);
  });

  it("registers motebit_task when handleAgentTask is provided", async () => {
    const deps = makeDeps({
      handleAgentTask: async function* () {
        /* empty */
      },
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("motebit_task")).toBe(true);
  });
});

// ============================================================
// McpServerAdapter — synthetic tool execution
// ============================================================

describe("McpServerAdapter — synthetic tool execution", () => {
  it("motebit_query calls sendMessage and returns response", async () => {
    const sendMessage = vi.fn(async () => ({ response: "42 is the answer", memoriesFormed: 1 }));
    const deps = makeDeps({ sendMessage });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_query")!.handler;
    const result = (await handler({ message: "what is 42?" })) as {
      content: Array<{ text: string }>;
    };

    // stdio with no auth context is the owner (#943 round 10).
    expect(sendMessage).toHaveBeenCalledWith("what is 42?", "owner");
    expect(result.content[0]!.text).toContain("42 is the answer");
    expect(result.content[0]!.text).toContain("memories_formed");
    expect(result.content[0]!.text).toContain("[motebit:");
  });

  it("motebit_remember stores memory and returns node_id", async () => {
    const storeMemory = vi.fn(async () => ({ ok: true as const, node_id: "mem-123" }));
    const deps = makeDeps({ storeMemory });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_remember")!.handler;
    const result = (await handler({ content: "remember this" })) as {
      content: Array<{ text: string }>;
    };

    expect(storeMemory).toHaveBeenCalledWith("remember this", undefined);
    expect(result.content[0]!.text).toContain("mem-123");
  });

  it("motebit_remember rejects medical sensitivity", async () => {
    const storeMemory = vi.fn(async () => ({ ok: true as const, node_id: "x" }));
    const deps = makeDeps({ storeMemory });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_remember")!.handler;
    const result = (await handler({ content: "test", sensitivity: "medical" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Denied");
    expect(storeMemory).not.toHaveBeenCalled();
  });

  it("motebit_remember rejects financial sensitivity", async () => {
    const storeMemory = vi.fn(async () => ({ ok: true as const, node_id: "x" }));
    const deps = makeDeps({ storeMemory });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_remember")!.handler;
    const result = (await handler({ content: "test", sensitivity: "financial" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(storeMemory).not.toHaveBeenCalled();
  });

  it("motebit_remember rejects secret sensitivity", async () => {
    const storeMemory = vi.fn(async () => ({ ok: true as const, node_id: "x" }));
    const deps = makeDeps({ storeMemory });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_remember")!.handler;
    const result = (await handler({ content: "test", sensitivity: "secret" })) as {
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(storeMemory).not.toHaveBeenCalled();
  });

  it("motebit_remember rejects personal sensitivity from external callers", async () => {
    const storeMemory = vi.fn(async () => ({ ok: true as const, node_id: "ok-1" }));
    const deps = makeDeps({ storeMemory });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_remember")!.handler;
    const result = (await handler({ content: "test", sensitivity: "personal" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(storeMemory).not.toHaveBeenCalled();
  });

  it("motebit_recall returns query results", async () => {
    const queryMemories = vi.fn(async () => [
      { content: "memory 1", confidence: 0.9, similarity: 0.85 },
      { content: "memory 2", confidence: 0.7, similarity: 0.6 },
    ]);
    const deps = makeDeps({ queryMemories });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_recall")!.handler;
    const result = (await handler({ query: "what happened?" })) as {
      content: Array<{ text: string }>;
    };

    // stdio: the owner by construction (#943) — the verdict rides the dep call.
    expect(queryMemories).toHaveBeenCalledWith("what happened?", undefined, "owner");
    expect(result.content[0]!.text).toContain("memory 1");
    expect(result.content[0]!.text).toContain("memory 2");
  });

  it("motebit_recall passes limit", async () => {
    const queryMemories = vi.fn(async () => []);
    const deps = makeDeps({ queryMemories });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_recall")!.handler;
    await handler({ query: "test", limit: 5 });

    expect(queryMemories).toHaveBeenCalledWith("test", 5, "owner");
  });

  it("motebit_task iterates generator and returns receipt", async () => {
    const mockReceipt = {
      task_id: "t1",
      motebit_id: "m1",
      signature: "sig1",
      status: "completed",
      result: "done",
    };
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "working..." };
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({ prompt: "do something" })) as {
      content: Array<{ text: string }>;
    };

    expect(result.content[0]!.text).toContain("t1");
    expect(result.content[0]!.text).toContain("completed");
  });

  it("a halted motebit refuses motebit_task whatever handler is wired", async () => {
    // The gate lives on the MCP surface, not inside the default
    // handler, because `handleAgentTask` is an injection point: a
    // surface can replace it wholesale, and `motebit serve --direct`
    // does — executing tools itself and never reaching the runtime
    // entry where the halt is otherwise enforced. This stub stands in
    // for any such replacement.
    let ran = false;
    const handleAgentTask = async function* () {
      ran = true;
      yield { type: "text" as const, text: "should never run" };
    };
    const deps = makeDeps({ handleAgentTask });
    deps.haltRefusal = () => "this motebit has been stopped by its owner (halt abcd1234)";
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({ prompt: "do it" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(ran).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("stopped by its owner");
  });

  it("motebit_task returns fallback with receipt_missing when no receipt emitted", async () => {
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "just text" };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({ prompt: "do it" })) as {
      content: Array<{ text: string }>;
    };

    expect(result.content[0]!.text).toContain("just text");
    // Not "completed". This test used to assert the opposite, which pinned the
    // defect: a receipt is the only completion, so a run that produced none —
    // a halted worker refusing the task, a provider that died mid-stream — was
    // telling a paying delegator the reverse of what happened.
    expect(result.content[0]!.text).toContain("failed");
    expect(result.content[0]!.text).toContain("receipt_missing");
    expect(result.content[0]!.text).toContain("true");
  });

  it("motebit_task returns error for malformed receipt missing required fields", async () => {
    const mockReceipt = { task_id: "t1", status: "completed" }; // missing motebit_id, signature
    const handleAgentTask = async function* () {
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({ prompt: "do something" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("malformed receipt");
    expect(result.content[0]!.text).toContain("motebit_id");
    expect(result.content[0]!.text).toContain("signature");
  });

  it("motebit_task times out when generator does not complete", async () => {
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "start" };
      // Simulate a generator that never finishes by waiting longer than timeout
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      yield { type: "text" as const, text: "never reached" };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig({ taskTimeoutMs: 50 }), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({ prompt: "slow task" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("timed out");
    expect(result.content[0]!.text).toContain("50ms");
  });

  it("motebit_identity returns identityFileContent when provided", async () => {
    const deps = makeDeps({ identityFileContent: "# motebit.md\n---\nidentity..." });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_identity")!.handler;
    const result = (await handler()) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toContain("# motebit.md");
  });

  it("motebit_identity returns JSON fallback when no file content", async () => {
    const deps = makeDeps({
      motebitId: "test-id-abc",
      publicKeyHex: "deadbeef1234",
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_identity")!.handler;
    const result = (await handler()) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toContain("test-id-abc");
    expect(result.content[0]!.text).toContain("deadbeef1234");
  });

  it("motebit_tools returns tool list", async () => {
    const tools: ToolDefinition[] = [
      toolDef("search", { riskHint: { risk: RiskLevel.R0_READ } }),
      toolDef("execute", { riskHint: { risk: RiskLevel.R3_EXECUTE } }),
    ];
    const deps = makeDeps({ listTools: () => tools });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_tools")!.handler;
    const result = (await handler()) as { content: Array<{ text: string }> };

    const text = result.content[0]!.text;
    expect(text).toContain("search");
    expect(text).toContain("execute");
  });

  it("never serves a localOnly tool — even when the deps a surface built pass it through (#874)", async () => {
    // Raw deps that filter nothing, as the daemon's hand-built deps and an
    // attached frontend's do: the adapter itself is the chokepoint.
    const tools: ToolDefinition[] = [
      toolDef("search"),
      toolDef("retrieve_task_result", { localOnly: true }),
      toolDef("delegate_to_agent", { localOnly: true }),
    ];
    const deps = makeDeps({ listTools: () => tools, filterTools: (t) => t });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    expect(registrations.tools.has("search")).toBe(true);
    expect(registrations.tools.has("retrieve_task_result")).toBe(false);
    expect(registrations.tools.has("delegate_to_agent")).toBe(false);

    const handler = registrations.tools.get("motebit_tools")!.handler;
    const text = ((await handler()) as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain("search");
    expect(text).not.toContain("retrieve_task_result");
    expect(text).not.toContain("delegate_to_agent");
  });

  it("synthetic tools log via logToolCall", async () => {
    const logToolCall = vi.fn();
    const deps = makeDeps({
      logToolCall,
      sendMessage: async () => ({ response: "ok", memoriesFormed: 0 }),
    });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_query")!.handler;
    await handler({ message: "test" });

    expect(logToolCall).toHaveBeenCalledWith(
      "motebit_query",
      { message: "test" },
      { ok: true, data: "ok" },
    );
  });
});

// ============================================================
// McpServerAdapter — HTTP auth
// ============================================================

describe("McpServerAdapter — HTTP auth", () => {
  it("rejects requests with wrong token", async () => {
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, authToken: "secret-token" }),
      makeDeps(),
    );
    await adapter.start();

    // The HTTP server is created internally. We test by making a real request.
    // Since port 0 picks a random port, we need to extract the actual port.
    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("allows /health without auth", async () => {
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, authToken: "secret-token" }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/health`);
    expect(res.status).toBe(200);

    await adapter.stop();
  });

  it("allows requests with correct token", async () => {
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, authToken: "correct-token" }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/health`);
    expect(res.status).toBe(200);

    // /mcp POST without body returns 400 (parse error), not 401 (auth passed)
    const msgRes = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer correct-token" },
    });
    expect(msgRes.status).toBe(400);

    await adapter.stop();
  });

  it("rejects when authToken is not configured and no token provided", async () => {
    const adapter = new McpServerAdapter(makeConfig({ transport: "http", port: 0 }), makeDeps());
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // No Authorization header — must be rejected (fail-closed)
    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });
});

// ============================================================
// InboundCredentialVerifier
// ============================================================

describe("StaticTokenVerifier", () => {
  it("returns true for matching token", async () => {
    const v = new StaticTokenVerifier("abc123");
    expect(await v.verify("abc123")).toBe(true);
  });

  it("returns false for non-matching token", async () => {
    const v = new StaticTokenVerifier("abc123");
    expect(await v.verify("wrong")).toBe(false);
  });
});

describe("McpServerAdapter — credentialVerifier", () => {
  it("accepts token when custom verifier returns true", async () => {
    const verifier: InboundCredentialVerifier = { verify: async () => true };
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, credentialVerifier: verifier }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // Auth passes → 400 (parse error on empty POST body, not 401)
    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer any-token" },
    });
    expect(res.status).toBe(400);

    await adapter.stop();
  });

  it("rejects token when custom verifier returns false", async () => {
    const verifier: InboundCredentialVerifier = { verify: async () => false };
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, credentialVerifier: verifier }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer any-token" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("rejects when custom verifier throws (fail-closed)", async () => {
    const verifier: InboundCredentialVerifier = {
      verify: async () => {
        throw new Error("verifier broken");
      },
    };
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, credentialVerifier: verifier }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer any-token" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("credentialVerifier takes precedence over authToken", async () => {
    // verifier rejects everything; authToken would accept "static-secret"
    const verifier: InboundCredentialVerifier = { verify: async () => false };
    const adapter = new McpServerAdapter(
      makeConfig({
        transport: "http",
        port: 0,
        authToken: "static-secret",
        credentialVerifier: verifier,
      }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // Even though authToken matches, credentialVerifier takes precedence and rejects
    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer static-secret" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("rejects when no bearer token and credentialVerifier is set", async () => {
    const verifier: InboundCredentialVerifier = { verify: async () => true };
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, credentialVerifier: verifier }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // No Authorization header — bearerToken is undefined, verifier never called with valid token
    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });
});

// ============================================================
// McpServerAdapter — mutual authentication (motebit tokens)
// ============================================================

describe("McpServerAdapter — mutual authentication", () => {
  // Helper: create a fake base64url-encoded claims payload
  function fakeClaimsB64(claims: Record<string, unknown>): string {
    const json = JSON.stringify(claims);
    // btoa then make URL-safe
    return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  it("rejects motebit: token when caller is not in knownCallers and no resolveCallerKey", async () => {
    const claims = {
      mid: "unknown-caller-id",
      did: "d1",
      iat: Date.now(),
      exp: Date.now() + 60000,
    };
    const token = `${fakeClaimsB64(claims)}.fakesig`;

    const adapter = new McpServerAdapter(
      makeConfig({
        transport: "http",
        port: 0,
        knownCallers: new Map(), // empty — no known callers
      }),
      makeDeps({
        verifySignedToken: vi.fn(async () => null),
      }),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer motebit:${token}` },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid motebit token");

    await adapter.stop();
  });

  it("rejects motebit: token when caller is blocked in knownCallers", async () => {
    const callerId = "blocked-caller-id";
    const claims = { mid: callerId, did: "d1", iat: Date.now(), exp: Date.now() + 60000 };
    const token = `${fakeClaimsB64(claims)}.fakesig`;

    const knownCallers = new Map<
      string,
      { publicKey: string; trustLevel: import("../index.js").AgentTrustLevel }
    >();
    const { AgentTrustLevel: ATL } = await import("../index.js");
    knownCallers.set(callerId, {
      publicKey: "aabbccdd".repeat(8),
      trustLevel: ATL.Blocked,
    });

    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, knownCallers }),
      makeDeps({
        verifySignedToken: vi.fn(async () => null), // won't be reached (blocked before verification)
      }),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer motebit:${token}` },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("rejects motebit: token with malformed payload (no dot)", async () => {
    const adapter = new McpServerAdapter(makeConfig({ transport: "http", port: 0 }), makeDeps());
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer motebit:nodothere" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("rejects motebit: token with invalid base64 in claims", async () => {
    const adapter = new McpServerAdapter(makeConfig({ transport: "http", port: 0 }), makeDeps());
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer motebit:!!!invalid!!!.sig" },
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("rejects motebit: token when resolveCallerKey returns blocked", async () => {
    const { AgentTrustLevel: ATL } = await import("../index.js");
    const callerId = "resolve-blocked-id";
    const claims = {
      mid: callerId,
      did: "d1",
      iat: Date.now(),
      exp: Date.now() + 60000,
      jti: "j1",
      aud: "mcp:call",
      sub: makeDeps().motebitId,
    };
    const token = `${fakeClaimsB64(claims)}.fakesig`;

    const resolveCallerKey = vi.fn(async () => ({
      publicKey: "aabbccdd".repeat(8),
      trustLevel: ATL.Blocked,
    }));

    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0 }),
      makeDeps({
        resolveCallerKey,
        verifySignedToken: vi.fn(async () => null), // won't be reached (blocked before verification)
      }),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer motebit:${token}` },
    });
    expect(res.status).toBe(401);
    expect(resolveCallerKey).toHaveBeenCalledWith(callerId);

    await adapter.stop();
  });

  it("static auth still works (backward compat)", async () => {
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, authToken: "my-secret" }),
      makeDeps(),
    );
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // Wrong token
    const res1 = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
    });
    expect(res1.status).toBe(401);

    // Correct token (400 = auth passed, invalid session)
    const res2 = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer my-secret" },
    });
    expect(res2.status).toBe(400);

    await adapter.stop();
  });

  it("rejects when no authToken and no motebit: prefix", async () => {
    const adapter = new McpServerAdapter(makeConfig({ transport: "http", port: 0 }), makeDeps());
    await adapter.start();

    const server = (adapter as unknown as { httpServer: import("node:http").Server }).httpServer;
    const addr = server.address() as import("node:net").AddressInfo;

    // No auth header at all — fail-closed
    const res = await fetch(`http://localhost:${addr.port}/mcp`, {
      method: "POST",
    });
    expect(res.status).toBe(401);

    await adapter.stop();
  });

  it("caller identity is passed to validateTool when verified", async () => {
    // This tests the integration: once a motebit caller is verified,
    // subsequent tool calls receive the caller context.
    // We test indirectly via the handleToolCall path using a registered tool.
    const { AgentTrustLevel: ATL } = await import("../index.js");

    const validateTool = vi.fn(() => ({ allowed: true, requiresApproval: false }));
    const tool = toolDef("test_tool", {
      inputSchema: {
        type: "object",
        properties: { x: { type: "string" } },
        required: ["x"],
      },
    });

    const deps = makeDeps({
      listTools: () => [tool],
      filterTools: (t) => t,
      validateTool,
    });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    // The HTTP handler attaches the verified caller to ITS request as the
    // SDK's per-request `authInfo` (#880) — simulate that request context.
    const extra = {
      authInfo: {
        token: "t",
        clientId: "caller-mote-id",
        scopes: [],
        extra: { motebit_caller: { motebitId: "caller-mote-id", trustLevel: ATL.Verified } },
      },
    };

    // Invoke the tool handler
    const handler = registrations.tools.get("test_tool")!.handler;
    await handler({ x: "hello" }, extra);

    // validateTool should receive the caller identity
    expect(validateTool).toHaveBeenCalledWith(
      tool,
      { x: "hello" },
      { motebitId: "caller-mote-id", trustLevel: ATL.Verified },
    );
  });

  it("validateTool receives undefined caller when no motebit auth", async () => {
    const validateTool = vi.fn(() => ({ allowed: true, requiresApproval: false }));
    const tool = toolDef("plain_tool", {
      inputSchema: {
        type: "object",
        properties: { y: { type: "number" } },
        required: ["y"],
      },
    });

    const deps = makeDeps({
      listTools: () => [tool],
      filterTools: (t) => t,
      validateTool,
    });

    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("plain_tool")!.handler;
    await handler({ y: 42 });

    // No motebit auth, so caller is undefined
    expect(validateTool).toHaveBeenCalledWith(tool, { y: 42 }, undefined);
  });

  it("an HTTP tool call with no request auth context is refused, never judged as the owner (#880)", async () => {
    const validateTool = vi.fn(() => ({ allowed: true, requiresApproval: false }));
    const executeTool = vi.fn(async () => ({ ok: true, data: "ran" }));
    const tool = toolDef("plain_tool");
    const adapter = new McpServerAdapter(
      makeConfig({ transport: "http", port: 0, authToken: "t" }),
      makeDeps({ listTools: () => [tool], filterTools: (t) => t, validateTool, executeTool }),
    );
    // The mocked McpServer never binds; build the tool table directly.
    await (adapter as unknown as { createServer(): Promise<unknown> }).createServer();
    const handler = registrations.tools.get("plain_tool")!.handler;
    const result = (await handler({})) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no authenticated caller context/);
    expect(validateTool).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });
});

// ============================================================
// McpServerAdapter — motebit_task scope enforcement
// ============================================================

describe("McpServerAdapter — motebit_task scope enforcement", () => {
  // Helper: create a real signed delegation token for testing
  async function createDelegationToken(scope: string): Promise<string> {
    const { generateKeypair, signDelegation, bytesToHex } = await import("@motebit/encryption");

    const delegatorKp = await generateKeypair();
    const delegateKp = await generateKeypair();

    const token = await signDelegation(
      {
        delegator_id: "mote-delegator",
        delegator_public_key: bytesToHex(delegatorKp.publicKey),
        delegate_id: "mote-delegate",
        delegate_public_key: bytesToHex(delegateKp.publicKey),
        scope,
        issued_at: Date.now(),
        expires_at: Date.now() + 3600_000,
      },
      delegatorKp.privateKey,
    );

    return JSON.stringify(token);
  }

  it("motebit_task succeeds when required_capabilities are within delegated scope", async () => {
    const mockReceipt = {
      task_id: "t1",
      motebit_id: "m1",
      signature: "sig1",
      status: "completed",
      result: "done",
    };
    const handleAgentTask = async function* () {
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const tokenJson = await createDelegationToken("web_search,read_url");
    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "search for something",
      delegation_token: tokenJson,
      required_capabilities: ["web_search"],
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("t1");
    expect(result.content[0]!.text).toContain("completed");
  });

  it("motebit_task fails when required_capabilities are outside delegated scope", async () => {
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "should not reach here" };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const tokenJson = await createDelegationToken("web_search");
    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "read a URL",
      delegation_token: tokenJson,
      required_capabilities: ["read_url"],
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("read_url");
    expect(result.content[0]!.text).toContain("not within delegated scope");
  });

  it("motebit_task succeeds with wildcard scope delegation", async () => {
    const mockReceipt = {
      task_id: "t2",
      motebit_id: "m2",
      signature: "sig2",
      status: "completed",
      result: "ok",
    };
    const handleAgentTask = async function* () {
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const tokenJson = await createDelegationToken("*");
    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "do anything",
      delegation_token: tokenJson,
      required_capabilities: ["web_search", "read_url", "execute_code"],
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("t2");
  });

  it("motebit_task rejects invalid delegation token JSON", async () => {
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "nope" };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "test",
      delegation_token: "not valid json {{{",
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not valid JSON");
  });

  it("motebit_task rejects delegation token with invalid signature", async () => {
    const handleAgentTask = async function* () {
      yield { type: "text" as const, text: "nope" };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    // Create a valid token then tamper with the scope to invalidate signature
    const { generateKeypair, signDelegation, bytesToHex } = await import("@motebit/encryption");
    const kp1 = await generateKeypair();
    const kp2 = await generateKeypair();
    const token = await signDelegation(
      {
        delegator_id: "a",
        delegator_public_key: bytesToHex(kp1.publicKey),
        delegate_id: "b",
        delegate_public_key: bytesToHex(kp2.publicKey),
        scope: "web_search",
        issued_at: Date.now(),
        expires_at: Date.now() + 3600_000,
      },
      kp1.privateKey,
    );
    // Tamper with scope
    const tampered = { ...token, scope: "TAMPERED" };

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "test",
      delegation_token: JSON.stringify(tampered),
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("invalid signature");
  });

  it("motebit_task includes delegated_scope in receipt when delegation token provided", async () => {
    // Service is responsible for including delegated_scope before signing
    const handleAgentTask = async function* (
      _prompt: string,
      options?: { delegatedScope?: string; relayTaskId?: string },
    ) {
      const mockReceipt: Record<string, unknown> = {
        task_id: "t3",
        motebit_id: "m3",
        signature: "sig3",
        status: "completed",
        result: "scoped",
        ...(options?.delegatedScope ? { delegated_scope: options.delegatedScope } : {}),
      };
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const tokenJson = await createDelegationToken("web_search,read_url");
    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "do something scoped",
      delegation_token: tokenJson,
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toContain("web_search,read_url");
    expect(result.content[0]!.text).toContain("delegated_scope");
  });

  it("motebit_task works normally without delegation token (backward compat)", async () => {
    const mockReceipt = {
      task_id: "t4",
      motebit_id: "m4",
      signature: "sig4",
      status: "completed",
      result: "no scope",
    };
    const handleAgentTask = async function* () {
      yield { type: "task_result" as const, receipt: mockReceipt };
    };
    const deps = makeDeps({ handleAgentTask });
    const adapter = new McpServerAdapter(makeConfig(), deps);
    await adapter.start();

    const handler = registrations.tools.get("motebit_task")!.handler;
    const result = (await handler({
      prompt: "do something",
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("t4");
    expect(result.content[0]!.text).not.toContain("delegated_scope");
  });
});

// ============================================================
// Task admission — a priced worker runs only relay-admitted tasks
// ============================================================

describe("McpServerAdapter — task admission (dispatch_token)", () => {
  // Real keys + the canonical mint seam: the fixtures are adversarial
  // (wrong key / wrong audience / wrong worker / expired / replayed), which
  // the seam structurally refuses to produce, so this file builds them.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  type Enc = typeof import("@motebit/encryption");
  let enc: Enc;
  const WORKER = "a1b2c3d4-e5f6-7890-abcd-ef0123456789";

  beforeEach(async () => {
    enc = await import("@motebit/encryption");
  });

  function captureTask(): {
    handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]>;
    calls: Array<{ prompt: string; relayTaskId?: string }>;
  } {
    const calls: Array<{ prompt: string; relayTaskId?: string }> = [];
    const handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]> = async function* (
      prompt,
      options,
    ) {
      calls.push({ prompt, relayTaskId: options?.relayTaskId });
      yield {
        type: "task_result" as const,
        receipt: { task_id: "t1", motebit_id: WORKER, signature: "s", status: "completed" },
      };
    };
    return { handleAgentTask, calls };
  }

  async function digestOf(prompt: string): Promise<string> {
    return enc.bytesToHex(await enc.sha256(new TextEncoder().encode(prompt)));
  }

  async function mint(
    priv: Uint8Array,
    over: Partial<{
      mid: string;
      aud: string;
      sub: string | undefined;
      digest: string | undefined;
      nowMs: number;
      ttlMs: number;
    }> = {},
  ): Promise<string> {
    const { token } = await enc.mintAudienceToken(
      {
        mid: over.mid ?? WORKER,
        did: "relay-did",
        aud: over.aud ?? "task:dispatch",
        ...("sub" in over ? (over.sub != null ? { sub: over.sub } : {}) : { sub: "task-1" }),
        // Every fixture prompt is "p" unless a case says otherwise.
        ...("digest" in over
          ? over.digest != null
            ? { digest: over.digest }
            : {}
          : { digest: await digestOf("p") }),
        ...(over.nowMs != null ? { nowMs: over.nowMs } : {}),
        ...(over.ttlMs != null ? { ttlMs: over.ttlMs } : {}),
      },
      priv,
    );
    return token;
  }

  async function adapterWith(
    relayPublicKey: string | (() => Promise<string | null>),
    handleAgentTask: MotebitServerDeps["handleAgentTask"],
  ): Promise<ToolHandler> {
    const adapter = new McpServerAdapter(
      makeConfig({ taskAdmission: { relayPublicKey } }),
      makeDeps({ handleAgentTask }),
    );
    await adapter.start();
    return registrations.tools.get("motebit_task")!.handler;
  }

  function text(result: unknown): string {
    return (result as { content: Array<{ text: string }> }).content[0]!.text;
  }

  it("without taskAdmission, motebit_task runs as before (no token required)", async () => {
    const { handleAgentTask, calls } = captureTask();
    const adapter = new McpServerAdapter(makeConfig(), makeDeps({ handleAgentTask }));
    await adapter.start();
    const handler = registrations.tools.get("motebit_task")!.handler;
    await handler({ prompt: "p", relay_task_id: "r-1" });
    expect(calls).toEqual([{ prompt: "p", relayTaskId: "r-1" }]);
  });

  it("denies a task with no dispatch_token before any work starts", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const res = await handler({ prompt: "p" });
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(text(res)).toMatch(/^Denied: this service admits work only through its relay/);
    expect(calls).toHaveLength(0);
  });

  it("admits a relay-signed token for this worker and binds relayTaskId to its sub", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const res = await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey) });
    expect((res as { isError?: boolean }).isError).toBeUndefined();
    expect(calls).toEqual([{ prompt: "p", relayTaskId: "task-1" }]);
  });

  it("hands the handler the ADMITTED task id (the token's sub) — never a caller-supplied id", async () => {
    const relay = await enc.generateKeypair();
    const seen: Array<string | undefined> = [];
    const handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]> = async function* (
      _prompt,
      options,
    ) {
      seen.push(options?.admittedRelayTaskId);
      yield {
        type: "task_result" as const,
        receipt: { task_id: "t1", motebit_id: WORKER, signature: "s", status: "completed" },
      };
    };
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey, { sub: "adm-1" }) });
    // Without admission, a claimed relay_task_id is passed as relayTaskId but
    // is NOT an admitted id (per-task state must not key on it).
    const open = new McpServerAdapter(makeConfig(), makeDeps({ handleAgentTask }));
    await open.start();
    await registrations.tools.get("motebit_task")!.handler({ prompt: "p", relay_task_id: "r-9" });
    expect(seen).toEqual(["adm-1", undefined]);
  });

  it("the token's sub is the binding — a claimed relay_task_id that disagrees is refused", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const res = await handler({
      prompt: "p",
      relay_task_id: "someone-elses-task",
      dispatch_token: await mint(relay.privateKey),
    });
    expect(text(res)).toContain("relay_task_id does not match dispatch_token");
    expect(calls).toHaveLength(0);
  });

  it("refuses tokens signed by a key other than the pinned relay key", async () => {
    const relay = await enc.generateKeypair();
    const impostor = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const res = await handler({ prompt: "p", dispatch_token: await mint(impostor.privateKey) });
    expect(text(res)).toContain("dispatch_token invalid or expired");
    expect(calls).toHaveLength(0);
  });

  it("refuses a wrong audience, a token for another worker, a token with no sub, and an expired token", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const cases: Array<[string, string]> = [
      [await mint(relay.privateKey, { aud: "task:submit" }), "audience mismatch"],
      [await mint(relay.privateKey, { mid: "other-worker" }), "different worker"],
      [await mint(relay.privateKey, { sub: undefined }), "carries no task id"],
      [
        await mint(relay.privateKey, { nowMs: Date.now() - 60_000, ttlMs: 1_000 }),
        "invalid or expired",
      ],
    ];
    for (const [token, reason] of cases) {
      const res = await handler({ prompt: "p", dispatch_token: token });
      expect(text(res)).toContain(reason);
    }
    expect(calls).toHaveLength(0);
  });

  it("the token admits THIS prompt — a different prompt, or a token with no digest, is refused", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const swapped = await handler({
      prompt: "something more expensive",
      dispatch_token: await mint(relay.privateKey),
    });
    expect(text(swapped)).toContain("digest mismatch");
    const none = await handler({
      prompt: "p",
      dispatch_token: await mint(relay.privateKey, { sub: "task-2", digest: undefined }),
    });
    expect(text(none)).toContain("no prompt digest");
    expect(calls).toHaveLength(0);
    // A refused presentation must not consume the admission.
    await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey) });
    expect(calls.map((c) => c.relayTaskId)).toEqual(["task-1"]);
  });

  it("uses an injected durable AdmittedTaskStore so a restart cannot re-admit a live token", async () => {
    const relay = await enc.generateKeypair();
    const persisted = new Map<string, number>();
    const store = {
      has: (id: string) => persisted.has(id),
      add: (id: string, exp: number) => {
        persisted.set(id, exp);
      },
    };
    const relayKey = enc.bytesToHex(relay.publicKey);
    const first = captureTask();
    const a1 = new McpServerAdapter(
      makeConfig({ taskAdmission: { relayPublicKey: relayKey, admittedStore: store } }),
      makeDeps({ handleAgentTask: first.handleAgentTask }),
    );
    await a1.start();
    const token = await mint(relay.privateKey, { sub: "durable-1" });
    await registrations.tools.get("motebit_task")!.handler({ prompt: "p", dispatch_token: token });
    expect(first.calls).toHaveLength(1);

    // "Restart": a fresh adapter over the same store.
    const second = captureTask();
    const a2 = new McpServerAdapter(
      makeConfig({ taskAdmission: { relayPublicKey: relayKey, admittedStore: store } }),
      makeDeps({ handleAgentTask: second.handleAgentTask }),
    );
    await a2.start();
    const res = await registrations.tools
      .get("motebit_task")!
      .handler({ prompt: "p", dispatch_token: token });
    expect(text(res)).toContain("already admitted");
    expect(second.calls).toHaveLength(0);
  });

  it("two SIMULTANEOUS presentations of one token admit exactly once, even over an async store", async () => {
    const relay = await enc.generateKeypair();
    const persisted = new Map<string, number>();
    // An async store with a real gap between has() and add() — the shape that
    // lets two callers both observe "not admitted".
    const store = {
      has: async (id: string) => {
        await new Promise((r) => setTimeout(r, 5));
        return persisted.has(id);
      },
      add: async (id: string, exp: number) => {
        await new Promise((r) => setTimeout(r, 5));
        persisted.set(id, exp);
      },
    };
    const { handleAgentTask, calls } = captureTask();
    const adapter = new McpServerAdapter(
      makeConfig({
        taskAdmission: { relayPublicKey: enc.bytesToHex(relay.publicKey), admittedStore: store },
      }),
      makeDeps({ handleAgentTask }),
    );
    await adapter.start();
    const handler = registrations.tools.get("motebit_task")!.handler;
    const token = await mint(relay.privateKey, { sub: "race-1" });
    const results = await Promise.all([
      handler({ prompt: "p", dispatch_token: token }),
      handler({ prompt: "p", dispatch_token: token }),
      handler({ prompt: "p", dispatch_token: token }),
    ]);
    expect(calls).toHaveLength(1);
    expect(results.filter((r) => (r as { isError?: boolean }).isError).length).toBe(2);
  });

  it("re-admits a task whose earlier run produced NO receipt (honest retry), and refuses one that completed", async () => {
    // The retry gap named in docs/doctrine/task-admission.md: an intent-stable
    // resubmission replays the same token. A run cut short must not strand
    // the task for the token's whole TTL; a run that produced a receipt must
    // never run twice.
    const relay = await enc.generateKeypair();
    let produceReceipt = false;
    const calls: string[] = [];
    const handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]> = async function* (
      prompt,
    ) {
      calls.push(prompt);
      if (produceReceipt) {
        yield {
          type: "task_result" as const,
          receipt: { task_id: "t1", motebit_id: WORKER, signature: "s", status: "completed" },
        };
      } else {
        yield { type: "text" as const, text: "partial, then the provider died" };
      }
    };
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const token = await mint(relay.privateKey, { sub: "retry-1" });

    const first = await handler({ prompt: "p", dispatch_token: token });
    expect(text(first)).toContain("receipt_missing");
    // Same token, honest retry: admitted again because nothing completed.
    produceReceipt = true;
    const second = await handler({ prompt: "p", dispatch_token: token });
    expect(text(second)).not.toContain("already admitted");
    expect(calls).toHaveLength(2);
    // Now a receipt exists: a third presentation is refused.
    const third = await handler({ prompt: "p", dispatch_token: token });
    expect(text(third)).toContain("one completed execution");
    expect(calls).toHaveLength(2);
  });

  it("refuses a second presentation while the first run is still in flight", async () => {
    const relay = await enc.generateKeypair();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]> = async function* () {
      await gate;
      yield {
        type: "task_result" as const,
        receipt: { task_id: "t1", motebit_id: WORKER, signature: "s", status: "completed" },
      };
    };
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const token = await mint(relay.privateKey, { sub: "inflight-1" });
    const firstRun = handler({ prompt: "p", dispatch_token: token });
    await new Promise((r) => setTimeout(r, 10));
    const second = await handler({ prompt: "p", dispatch_token: token });
    expect(text(second)).toContain("this task is running");
    release();
    const first = await firstRun;
    expect((first as { isError?: boolean }).isError).not.toBe(true);
  });

  it("a store WITHOUT completion tracking keeps the strict rule: one admission, ever", async () => {
    const relay = await enc.generateKeypair();
    const persisted = new Map<string, number>();
    const strictStore = {
      has: (id: string) => persisted.has(id),
      add: (id: string, exp: number) => {
        persisted.set(id, exp);
      },
    };
    const handleAgentTask: NonNullable<MotebitServerDeps["handleAgentTask"]> = async function* () {
      yield { type: "text" as const, text: "no receipt" };
    };
    const adapter = new McpServerAdapter(
      makeConfig({
        taskAdmission: {
          relayPublicKey: enc.bytesToHex(relay.publicKey),
          admittedStore: strictStore,
        },
      }),
      makeDeps({ handleAgentTask }),
    );
    await adapter.start();
    const handler = registrations.tools.get("motebit_task")!.handler;
    const token = await mint(relay.privateKey, { sub: "strict-1" });
    await handler({ prompt: "p", dispatch_token: token });
    const replay = await handler({ prompt: "p", dispatch_token: token });
    expect(text(replay)).toContain("already admitted");
  });

  it("admits each relay task at most once — replaying the token or re-minting for the same sub is refused", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(enc.bytesToHex(relay.publicKey), handleAgentTask);
    const token = await mint(relay.privateKey, { sub: "task-9" });
    await handler({ prompt: "p", dispatch_token: token });
    const replay = await handler({ prompt: "p", dispatch_token: token });
    expect(text(replay)).toContain("already admitted");
    const reminted = await handler({
      prompt: "p",
      dispatch_token: await mint(relay.privateKey, { sub: "task-9" }),
    });
    expect(text(reminted)).toContain("already admitted");
    // A different task under the same key still runs.
    await handler({
      prompt: "p",
      dispatch_token: await mint(relay.privateKey, { sub: "task-10" }),
    });
    expect(calls.map((c) => c.relayTaskId)).toEqual(["task-9", "task-10"]);
  });

  it("fails closed while the relay key resolver returns null, then admits once it resolves (memoized)", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    let available = false;
    const resolver = vi.fn(async () => (available ? enc.bytesToHex(relay.publicKey) : null));
    const handler = await adapterWith(resolver, handleAgentTask);

    const denied = await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey) });
    expect(text(denied)).toContain("relay public key unavailable");
    expect(calls).toHaveLength(0);

    available = true;
    await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey, { sub: "a" }) });
    await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey, { sub: "b" }) });
    expect(calls.map((c) => c.relayTaskId)).toEqual(["a", "b"]);
    // One failed attempt + one successful resolution; never re-fetched after success.
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it("a resolver that yields a malformed key denies (never a partial or zero key)", async () => {
    const relay = await enc.generateKeypair();
    const { handleAgentTask, calls } = captureTask();
    const handler = await adapterWith(async () => "not-hex", handleAgentTask);
    const res = await handler({ prompt: "p", dispatch_token: await mint(relay.privateKey) });
    expect(text(res)).toContain("relay public key unavailable");
    expect(calls).toHaveLength(0);
  });
});
