/**
 * summarize_search tool definition and handler factory.
 * Separated from index.ts so tests can import without triggering main().
 */

import type { ToolDefinition, ToolResult } from "@motebit/sdk";
import type { McpClientAdapter } from "@motebit/mcp-client";

export const summarizeSearchDefinition: ToolDefinition = {
  outbound: true,
  name: "summarize_search",
  description: "Search the web via a delegate service, return top 3 results with a summary prefix.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
    },
    required: ["query"],
  },
};

/**
 * Create the summarize_search handler that delegates to web-search via MCP.
 *
 * `ensureConnected` (optional) establishes the web-search link lazily on
 * the first invocation — the delegating service registers at boot and
 * connects to its dependency on the task path, so an unreachable
 * web-search fails THIS call rather than crashing the service. Covers
 * both the relay `handleAgentTask` path and any direct tool invocation.
 */
export function createSummarizeSearchHandler(
  webSearchAdapter: McpClientAdapter,
  ensureConnected?: () => Promise<void>,
): (args: Record<string, unknown>) => Promise<ToolResult> {
  return async (args: Record<string, unknown>): Promise<ToolResult> => {
    const rawQuery = args["query"];
    const query = typeof rawQuery === "string" ? rawQuery : "";
    if (!query) return { ok: false, error: "Missing query parameter" };

    if (ensureConnected != null) {
      try {
        await ensureConnected();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `web-search unreachable: ${msg}` };
      }
    }

    // Delegate to web-search's motebit_task (qualified name: serverName__toolName)
    const qualifiedName = `${webSearchAdapter.serverName}__motebit_task`;

    const result = await webSearchAdapter.executeTool(qualifiedName, { prompt: query });
    if (!result.ok) {
      return { ok: false, error: `Delegation failed: ${result.error ?? "unknown"}` };
    }
    // The web-search worker's signed receipt rides on THIS call's result
    // (#943); carry it up so the task that made the call embeds it.
    const carried =
      result.delegation_receipt != null ? { delegation_receipt: result.delegation_receipt } : {};

    // Parse the result and extract top 3 results
    try {
      const raw = typeof result.data === "string" ? result.data : JSON.stringify(result.data);
      // The result from motebit_task is a JSON receipt — extract the result field
      const receipt = JSON.parse(raw.replace(/\n\[motebit:[^\]]+\]$/, "")) as Record<
        string,
        unknown
      >;
      const rawResult = receipt["result"];
      const searchResults = typeof rawResult === "string" ? rawResult : raw;

      let parsed: unknown[];
      try {
        parsed = JSON.parse(searchResults) as unknown[];
      } catch {
        parsed = [];
      }

      const top3 = Array.isArray(parsed) ? parsed.slice(0, 3) : [];
      const summary = `Search results for "${query}" (top ${top3.length} via web-search delegate):\n${JSON.stringify(top3)}`;
      return { ok: true, data: summary, ...carried };
    } catch {
      return {
        ok: true,
        data: `Delegated search for "${query}": ${typeof result.data === "string" ? result.data : JSON.stringify(result.data)}`,
        ...carried,
      };
    }
  };
}
