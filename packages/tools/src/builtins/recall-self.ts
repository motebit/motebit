import type { ToolDefinition, ToolHandler } from "@motebit/sdk";

/**
 * `recall_self` — the interior tier of the answer engine.
 *
 * A motebit's first-resort knowledge about itself. The handler is a thin
 * wrapper over a caller-supplied search function that hits
 * `@motebit/self-knowledge`'s committed corpus. Ring 1 surfaces (web, CLI,
 * spatial) register this tool with `querySelfKnowledge` as the search
 * function; the tool itself stays zero-dependency.
 *
 * Format mirrors `recall_memories` — the ranked list is rendered as plain
 * text for the AI loop to summarize. Scores are exposed so the model can
 * decide whether a hit is strong enough to answer from, or whether to
 * fall through to web research.
 */

/** @internal */
export const recallSelfDefinition: ToolDefinition = {
  outbound: false,
  name: "recall_self",
  // Owner interior (the interior tier of the owner's answer engine): never served to another
  // principal, never offered to a foreign principal's turn (#880).
  localOnly: true,
  mode: "api",
  description:
    "Search your own committed knowledge about Motebit — who you are, how you work, the doctrine you live by. Use this BEFORE web_search when the user asks about Motebit, about yourself, or about any concept in your own documentation.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look up in interior knowledge" },
      limit: { type: "number", description: "Max chunks to return (default 3)" },
    },
    required: ["query"],
  },
};

/**
 * Shape expected from the search function. Kept structural rather than
 * importing from `@motebit/self-knowledge` so this module retains zero
 * cross-layer imports.
 */
export interface RecallSelfHit {
  source: string;
  title: string;
  content: string;
  score: number;
}

export function createRecallSelfHandler(
  searchFn: (query: string, limit: number) => Promise<RecallSelfHit[]>,
): ToolHandler {
  return async (args) => {
    const query = args.query as string;
    if (!query) return { ok: false, error: "Missing required parameter: query" };
    const limit = (args.limit as number) ?? 3;

    try {
      const hits = await searchFn(query, limit);
      if (hits.length === 0) {
        return {
          ok: true,
          data: `No interior knowledge matched "${query}". Consider web_search if the user is asking about something beyond Motebit itself.`,
        };
      }
      const formatted = hits
        .map(
          (h, i) =>
            `${i + 1}. [${h.source} · ${h.title} · score=${h.score.toFixed(2)}]\n${h.content}`,
        )
        .join("\n\n---\n\n");
      // Live-vs-committed boundary marker (typed-truth discipline): every
      // recall_self result is the COMMITTED self-description corpus — the
      // repo's account of its own design — never live runtime or network
      // state. Witnessed 2026-07-09: a corpus marketplace chunk was recited
      // as the current relay roster. The banner makes the provenance
      // unmissable at the dispatch layer, not just in the prompt.
      const banner =
        "[SELF_DESCRIPTION — committed repo corpus: design + intent, not live state. " +
        "For the current agent roster use discover_agents; for runtime state read the [Now] block.]";
      return { ok: true, data: `${banner}\n\n${formatted}` };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Interior recall error: ${msg}` };
    }
  };
}
