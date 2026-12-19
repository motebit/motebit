import { sanitizeRelayText } from "@motebit/sync-engine";

/**
 * The delegate dialog's submission body. The chosen agent is named as well as
 * addressed: an explicit `target_agent` equal to the path agent pins the task
 * to it — executed by it or by no one, never re-routed (#923 PR 0;
 * services/relay rule 33). A relay that predates the pin accepts it too.
 */
export function delegateSubmitBody(
  prompt: string,
  submitter: string,
  target: string,
): { prompt: string; submitted_by: string; target_agent: string } {
  return { prompt, submitted_by: submitter, target_agent: target };
}

/**
 * The delegate dialog's words for a 402 on task submission. A 402 that
 * carries a relay error code (`{ error, code, status }`) is a specific
 * refusal, and the relay's own words for it are the message: a deposit clears
 * only some 402s (never a `TASK_P2P_PROOF_REQUIRED`, which settles P2P), so
 * "add funds" would send the owner the wrong way (#923 PR 0). Only a codeless
 * 402 (the x402 challenge: the balance is below the price) reads as funding.
 */
export function describeDelegate402(body: string): string {
  let code: unknown;
  let error: unknown;
  try {
    ({ code, error } = JSON.parse(body) as { code?: unknown; error?: unknown });
  } catch {
    code = undefined;
  }
  if (typeof code === "string" && code !== "") {
    const words = typeof error === "string" && error !== "" ? error : body;
    return `The relay refused payment (${sanitizeRelayText(code, 64)}): ${sanitizeRelayText(words)}`;
  }
  return "Insufficient balance. Add funds and try again.";
}
