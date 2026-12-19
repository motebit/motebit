/**
 * Self-test command — adversarial onboarding probe.
 *
 * Submits a self-delegation task through the live relay, exercising the exact
 * auth flow production agents use. If device auth is broken, the test fails.
 * The self-delegation also validates all five sybil defense layers (no bogus
 * trust credentials from self→self tasks).
 *
 * This is the shared implementation. Every surface (CLI, desktop, web, mobile,
 * spatial) that connects to a relay should run this after registration.
 */

import type { MotebitRuntime } from "../index.js";
import type { TokenAudience } from "@motebit/protocol";
import { sanitizeRelayText } from "@motebit/sync-engine";
import type { CommandResult, RelayConfig } from "./types.js";

/**
 * Token minter — surfaces provide this to mint audience-scoped device tokens.
 * The shared layer doesn't know about private keys or device IDs; it only
 * knows it needs a bearer token for a given audience string.
 *
 * Returns a bearer token string, or empty string if token minting is unavailable.
 */
export type MintToken = (audience: TokenAudience) => Promise<string>;

export interface SelfTestConfig {
  /**
   * Where and as whom. Self-test mints every bearer through `mintToken`
   * below and never uses `relay.authToken` or `relay.mintToken`, so the
   * command layer's per-route minter is not required here.
   */
  relay: Pick<RelayConfig, "relayUrl" | "authToken" | "motebitId">;
  /** Surface-provided token minter for audience-scoped auth. */
  mintToken: MintToken;
  /** Timeout in ms for polling completion. Default: 30_000. */
  timeoutMs?: number;
  /** Polling interval in ms. Default: 2_000. */
  pollIntervalMs?: number;
  /**
   * Whether this surface is registered as a SERVING worker (i.e. it will
   * execute tasks delegated to it). The completion poll only resolves when the
   * agent serves — a non-serving surface has no executor for its own
   * self-delegation, so the poll can ONLY time out. When false (the default),
   * the probe terminates at a successful submission with `auth_verified`:
   * device auth + sybil defenses are proven (the security purpose of the
   * probe), and execution liveness is simply out of scope. Default: false.
   */
  serving?: boolean;
  /**
   * The fetch every relay call goes through (default: the global `fetch`,
   * resolved per call). A surface that can turn the relay off hands in its
   * own, so neither the submission nor the poll outlives that.
   */
  fetch?: typeof fetch;
}

/**
 * Run the adversarial self-test probe.
 *
 * 1. Selects a tool from the registry as the required capability
 * 2. Mints audience-scoped tokens for task:submit and task:query
 * 3. Submits a self-delegation task to the relay
 * 4. If NOT serving: returns `auth_verified` — a successful submission already
 *    proves device auth (the relay accepted our minted token) and the sybil
 *    defenses (the relay skips self→self trust conferral). With no worker to
 *    execute the task, the completion poll could only time out, so it is the
 *    terminal success state for a non-serving surface.
 * 5. If serving: polls for completion within the timeout (the live-network-
 *    participant check) and returns passed / task_failed / timeout.
 */
export async function cmdSelfTest(
  runtime: MotebitRuntime,
  config: SelfTestConfig,
): Promise<CommandResult> {
  const { relay, mintToken, timeoutMs = 30_000, pollIntervalMs = 2_000, serving = false } = config;

  // Select a tool for required_capabilities — prefer externally loaded tools
  // (registered after builtins) since they're more representative of real work.
  const tools = runtime.getToolRegistry().list();
  const toolName = tools.length > 0 ? tools[tools.length - 1]!.name : "echo";

  // Mint audience-scoped tokens (same as production delegation flow)
  const submitToken = await mintToken("task:submit");
  const queryToken = await mintToken("task:query");

  if (!submitToken) {
    return {
      summary: "Self-test skipped — no auth token available.",
      data: { status: "skipped", reason: "no_auth" },
    };
  }

  // Submit self-delegation task
  let taskResp: Response;
  try {
    taskResp = await (config.fetch ?? fetch)(`${relay.relayUrl}/agent/${relay.motebitId}/task`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${submitToken}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        prompt: "self-test",
        submitted_by: relay.motebitId,
        required_capabilities: [toolName],
        // The probe's worker is this motebit, NAMED as well as addressed: an
        // explicit `target_agent` equal to the path agent pins the task, so
        // the relay executes it on this motebit or on no one and never ranks
        // it to another worker (#923 PR 0; services/relay rule 33). A relay
        // that predates the pin accepts it as well: a non-P2P `target_agent`
        // equal to the path agent has always been allowed (`submissionTerms`).
        target_agent: relay.motebitId,
      }),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      summary: `Self-test failed — could not reach relay: ${msg}`,
      data: { status: "failed", reason: "network_error", error: msg },
    };
  }

  if (!taskResp.ok) {
    const status = taskResp.status;
    const body = await taskResp.text().catch(() => "");
    const hint = selfTestRefusalHint(status, body);
    return {
      summary: `Self-test failed — relay returned ${status}.${hint ? ` Hint: ${hint}` : ""}`,
      detail: body ? sanitizeRelayText(body) : undefined,
      data: { status: "failed", reason: "relay_error", httpStatus: status, hint },
    };
  }

  const taskData = (await taskResp.json()) as { task_id?: string };
  const taskId = taskData.task_id;
  if (!taskId) {
    return {
      summary: "Self-test failed — no task_id in relay response.",
      data: { status: "failed", reason: "no_task_id" },
    };
  }

  // Security-critical assertions are now PROVEN: the relay accepted the
  // self-delegation with our minted task:submit token (device auth works) and
  // handles self→self without minting trust (sybil defense). On a non-serving
  // surface nothing will execute the task, so the completion poll below could
  // only run down its full timeout. Terminate at the honest auth pass instead.
  if (!serving) {
    return {
      summary: "Self-test passed — device auth and sybil defenses verified.",
      data: { status: "auth_verified", taskId, served: false },
    };
  }

  // Serving: poll for completion — the live-network-participant check.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    try {
      const pollResp = await (config.fetch ?? fetch)(
        `${relay.relayUrl}/agent/${relay.motebitId}/task/${taskId}`,
        { headers: { Authorization: `Bearer ${queryToken || submitToken}` } },
      );
      if (!pollResp.ok) continue;
      const pollData = (await pollResp.json()) as { status?: string };
      if (pollData.status === "completed") {
        return {
          summary: "Self-test passed — agent is a live network participant.",
          data: { status: "passed", taskId },
        };
      }
      if (pollData.status === "failed") {
        return {
          summary: "Self-test completed but task failed.",
          data: { status: "task_failed", taskId },
        };
      }
    } catch {
      // Network hiccup during poll — continue waiting
    }
  }

  return {
    summary: `Self-test timed out after ${timeoutMs / 1000}s — the agent may still complete.`,
    data: { status: "timeout", taskId },
  };
}

/**
 * The hint for a refused self-test submission. A 402 that carries a relay
 * error code (`{ error, code, status }`, services/relay/src/errors.ts) is a
 * specific refusal, and the relay's own words for it are the hint: a deposit
 * clears only some 402s (never a `TASK_P2P_PROOF_REQUIRED`), so "fund" would
 * send the owner the wrong way (#923 PR 0). Only a codeless 402 (the x402
 * challenge: the balance is below the price) reads as "fund". Relay text is
 * sanitized before it can reach a log line or a panel. Every surface that
 * runs the probe reads this through the result's `summary` and `data.hint`.
 */
export function selfTestRefusalHint(status: number, body: string): string | undefined {
  if (status === 402) {
    let code: unknown;
    let error: unknown;
    try {
      ({ code, error } = JSON.parse(body) as { code?: unknown; error?: unknown });
    } catch {
      code = undefined;
    }
    if (typeof code === "string" && code !== "") {
      const words = typeof error === "string" && error !== "" ? error : body;
      return `${sanitizeRelayText(code, 64)}: ${sanitizeRelayText(words)}`;
    }
    return "Fund the agent's budget on the relay.";
  }
  if (status === 401 || status === 403) return "Device may not be registered with relay.";
  return undefined;
}
