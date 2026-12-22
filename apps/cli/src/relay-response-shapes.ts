/**
 * Shape checks for the relay answers the REPL's slash commands print (#1298).
 *
 * A relay answer is untrusted input. The slash commands used to cast
 * `resp.json()` to a TypeScript type and index into it — `.slice`,
 * `.padEnd`, `.length` on fields that may be absent — so a 200 whose body
 * lacked a field threw a TypeError. Where that happened outside a
 * try/catch (`/proposal <id>`) the rejection escaped `handleLine` and ended
 * the REPL process. Each reader below checks exactly the fields its command
 * reads and returns either the typed value or a short problem description.
 * The problem text is ours, never the relay's, so it is safe to print; the
 * VALUES returned are still relay text, and every print site passes them
 * through `sanitizeRelayText`.
 */

export type Shape<T> = { ok: true; value: T } | { ok: false; problem: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const bad = <T>(problem: string): Shape<T> => ({ ok: false, problem });
const good = <T>(value: T): Shape<T> => ({ ok: true, value });

/** The line a slash command prints when a relay answer fails its shape check. */
export function unexpectedRelayResponse(what: string, problem: string): string {
  return `Unexpected response from relay (${what}): ${problem}.`;
}

// ── /propose ────────────────────────────────────────────────────────────

export interface ProposeAck {
  proposal_id: string;
}

export function readProposeAck(body: unknown): Shape<ProposeAck> {
  if (!isObj(body)) return bad("not a JSON object");
  if (!isStr(body.proposal_id)) return bad("proposal_id missing or not a string");
  return good({ proposal_id: body.proposal_id });
}

// ── /proposals ──────────────────────────────────────────────────────────

export interface ProposalSummary {
  proposal_id: string;
  initiator_motebit_id: string;
  status: string;
  created_at: number;
}

export function readProposalList(body: unknown): Shape<ProposalSummary[]> {
  if (!isObj(body)) return bad("not a JSON object");
  if (!Array.isArray(body.proposals)) return bad("proposals missing or not an array");
  const out: ProposalSummary[] = [];
  for (const [i, p] of body.proposals.entries()) {
    if (!isObj(p)) return bad(`proposals[${i}] is not an object`);
    if (!isStr(p.proposal_id)) return bad(`proposals[${i}].proposal_id missing or not a string`);
    if (!isStr(p.initiator_motebit_id))
      return bad(`proposals[${i}].initiator_motebit_id missing or not a string`);
    if (!isStr(p.status)) return bad(`proposals[${i}].status missing or not a string`);
    if (!isNum(p.created_at)) return bad(`proposals[${i}].created_at missing or not a number`);
    out.push({
      proposal_id: p.proposal_id,
      initiator_motebit_id: p.initiator_motebit_id,
      status: p.status,
      created_at: p.created_at,
    });
  }
  return good(out);
}

// ── /proposal <id> ──────────────────────────────────────────────────────

export interface ProposalParticipant {
  motebit_id: string;
  assigned_steps: number[];
  response: string | null;
}

export interface ProposalDetail {
  proposal_id: string;
  initiator_motebit_id: string;
  status: string;
  plan_snapshot: unknown;
  created_at: number;
  expires_at: number;
  participants: ProposalParticipant[];
}

export function readProposalDetail(body: unknown): Shape<ProposalDetail> {
  if (!isObj(body)) return bad("not a JSON object");
  if (!isStr(body.proposal_id)) return bad("proposal_id missing or not a string");
  if (!isStr(body.initiator_motebit_id)) return bad("initiator_motebit_id missing or not a string");
  if (!isStr(body.status)) return bad("status missing or not a string");
  if (!isNum(body.created_at)) return bad("created_at missing or not a number");
  if (!isNum(body.expires_at)) return bad("expires_at missing or not a number");
  if (!Array.isArray(body.participants)) return bad("participants missing or not an array");
  const participants: ProposalParticipant[] = [];
  for (const [i, p] of body.participants.entries()) {
    if (!isObj(p)) return bad(`participants[${i}] is not an object`);
    if (!isStr(p.motebit_id)) return bad(`participants[${i}].motebit_id missing or not a string`);
    if (!Array.isArray(p.assigned_steps) || !p.assigned_steps.every(isNum))
      return bad(`participants[${i}].assigned_steps is not an array of numbers`);
    if (p.response != null && !isStr(p.response))
      return bad(`participants[${i}].response is not a string`);
    participants.push({
      motebit_id: p.motebit_id,
      assigned_steps: p.assigned_steps,
      response: p.response ?? null,
    });
  }
  return good({
    proposal_id: body.proposal_id,
    initiator_motebit_id: body.initiator_motebit_id,
    status: body.status,
    plan_snapshot: body.plan_snapshot,
    created_at: body.created_at,
    expires_at: body.expires_at,
    participants,
  });
}

export interface ProposalRespondAck {
  status: string;
  all_responded: boolean;
}

export function readProposalRespondAck(body: unknown): Shape<ProposalRespondAck> {
  if (!isObj(body)) return bad("not a JSON object");
  if (!isStr(body.status)) return bad("status missing or not a string");
  return good({ status: body.status, all_responded: body.all_responded === true });
}

// ── /discover and /delegate's prefix resolution ─────────────────────────

export interface DiscoveredAgentRow {
  motebit_id: string;
  /** Absent or non-string reads as null: display only. */
  endpoint_url: string | null;
  capabilities: string[];
  pricing: Array<{ capability?: string; unit_cost?: number }> | null;
}

export interface DiscoveredAgents {
  agents: DiscoveredAgentRow[];
  /** Rows dropped because they were not an object or had no string motebit_id. */
  skipped: number;
}

/**
 * The agent rows of a discovery answer. A malformed ROW is skipped and
 * counted, never fatal: one bad listing must not hide every valid one (a
 * `/delegate <prefix>` whose match is valid still resolves). Only a body
 * that is not an object with an `agents` array is refused.
 */
export function readDiscoveredAgents(body: unknown): Shape<DiscoveredAgents> {
  if (!isObj(body)) return bad("not a JSON object");
  if (!Array.isArray(body.agents)) return bad("agents missing or not an array");
  const agents: DiscoveredAgentRow[] = [];
  let skipped = 0;
  for (const a of body.agents as unknown[]) {
    if (!isObj(a) || !isStr(a.motebit_id)) {
      skipped++;
      continue;
    }
    const caps = Array.isArray(a.capabilities) ? a.capabilities.filter(isStr) : [];
    const pricing = Array.isArray(a.pricing)
      ? a.pricing.filter(isObj).map((p) => ({
          ...(isStr(p.capability) ? { capability: p.capability } : {}),
          ...(isNum(p.unit_cost) ? { unit_cost: p.unit_cost } : {}),
        }))
      : null;
    agents.push({
      motebit_id: a.motebit_id,
      endpoint_url: isStr(a.endpoint_url) ? a.endpoint_url : null,
      capabilities: caps,
      pricing,
    });
  }
  return good({ agents, skipped });
}

/** The line a command prints when discovery rows were skipped (a count, never relay text). */
export function skippedRowsLine(skipped: number): string {
  return `Skipped ${skipped} malformed agent row(s) in the relay's answer.`;
}

// ── /deposits ───────────────────────────────────────────────────────────

export interface DepositRow {
  amount: number;
  created_at: string | number;
  reference: string | null;
  description: string | null;
}

/** The deposit rows of a balance answer (`transactions` absent reads as none). */
export function readDeposits(body: unknown): Shape<DepositRow[]> {
  if (!isObj(body)) return bad("not a JSON object");
  if (body.transactions == null) return good([]);
  if (!Array.isArray(body.transactions)) return bad("transactions is not an array");
  const out: DepositRow[] = [];
  for (const [i, tx] of body.transactions.entries()) {
    if (!isObj(tx)) return bad(`transactions[${i}] is not an object`);
    if (tx.type !== "deposit") continue;
    if (!isNum(tx.amount)) return bad(`transactions[${i}].amount missing or not a number`);
    if (!isStr(tx.created_at) && !isNum(tx.created_at))
      return bad(`transactions[${i}].created_at missing`);
    out.push({
      amount: tx.amount,
      created_at: tx.created_at,
      reference: isStr(tx.reference) ? tx.reference : null,
      description: isStr(tx.description) ? tx.description : null,
    });
  }
  return good(out);
}

/** A timestamp from the relay as ISO text, or "—" when it is not a valid time. */
export function isoOrDash(t: unknown): string {
  if (!isNum(t) && !isStr(t)) return "—";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString();
}
