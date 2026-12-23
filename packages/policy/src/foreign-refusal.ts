/**
 * The one refusal another principal ever sees (#943, #970).
 *
 * A refusal's descriptive text is the OWNER's: the privacy gate's names the
 * owner's session tier and whether a sensitive slab item is open (#943); the
 * policy gate's names the owner's governance configuration — the operator-mode
 * setting ("Enable Operator Mode"), the allowed-domains list, the denylist,
 * the path allowlist, the approval band, the delegated scope (#970). A
 * stranger's `motebit_query` / `motebit_task`, a served MCP tool call, or an
 * attached frontend's remote caller gets THIS instead: one fixed, content-free
 * message, identical for every gate and every reason. (The single bit
 * "refused" is accepted.)
 *
 * Only the TEXT the other principal receives changes. The decision is the
 * gate's, unchanged; the owner's own calls keep the descriptive reason; the
 * audit log and the owner's event log keep the full detail.
 *
 * Defined here, in the policy layer, so every door that hands a refusal to
 * another principal — the runtime's turn and call paths, the MCP server's
 * served tools — speaks the same string. `@motebit/runtime` re-exports it.
 */
export const FOREIGN_REFUSAL_MESSAGE = "Refused: this motebit cannot serve this request right now.";
