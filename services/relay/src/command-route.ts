/**
 * Command endpoint — unified remote execution interface.
 *
 * POST /api/v1/agents/:motebitId/command
 *   { command: "state", args?: "...", envelope: SignedRequestEnvelope }
 *   → CommandResult
 *
 * Remote ingress is signed (`signed-request-envelope@1.0`, audience
 * `agent-command/{motebit_id}`): the agent's OWN identity signs the
 * command, the relay verifies at ingress against the registered
 * public key as defense in depth, and forwards the envelope VERBATIM
 * so every consuming surface re-verifies fail-closed — the relay is a
 * convenience layer, never the trust root (Rule 6;
 * `docs/doctrine/daemon-desktop-unification.md` increment 4).
 * Unsigned requests are rejected 401 — this path has no advertised
 * senders, so there is no tolerant-reader window.
 *
 * Two execution paths:
 * 1. Relay-side (balance, deposits, discover, proposals) — answered from relay DB
 * 2. Runtime-side (state, memories, audit, etc.) — forwarded to connected agent via WebSocket
 *
 * Runtime-side commands use a request/response correlation over WebSocket:
 * relay sends { type: "command_request", id, command, args, envelope }
 * agent responds { type: "command_response", id, result }
 * relay returns result to HTTP caller. Delivery is to ONE socket
 * (`sendToOne`): the socket main picks (the first OPEN candidate), except
 * that a verified pick is swapped for the NEWEST open verified socket of
 * the same device id — that machine's reconnect. An answer is accepted from the delivered peer's STABLE identity —
 * the same declared device id, else the same token `did`, else (a peer with
 * neither) any socket of the motebit — so the runtime's answer on its
 * reconnect lands exactly as it did before. The request waits until its
 * deadline (30 s unless the relay passes `commandTimeoutMs`) whatever
 * happens to the socket; at the deadline it answers 504 with an additive
 * `outcome`: `closed_after_delivery` when the delivered socket had closed or
 * been retired, else `silent`. A relay shutting down settles everything it
 * holds at once as `closed_after_delivery`.
 *
 * Sealed commands (spec/signed-request-envelope-v1.md §11): a request for a
 * runtime verb may carry `sealed_args` instead of `args`, signed under the
 * audience `agent-command-sealed/{motebit_id}`. The relay verifies the
 * digest over `{command, sealed_args}`, forwards `sealed_args` in the frame
 * (never `args` beside it), and routes it only to a peer announcing
 * `sealed_commands` — else 404 "device needs update", nothing delivered.
 * The answer comes back as `result: {sealed}` and is passed through
 * unchanged, so the HTTP body is `{"sealed": …}`. The relay reads neither.
 */

import {
  AGENT_COMMAND_REFUSALS,
  AGENT_COMMAND_RUNTIME_VERBS,
  AGENT_COMMAND_SEALED_CAPABILITY,
  verifyAgentCommandEnvelope,
} from "@motebit/crypto";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ConnectedDevice } from "./websocket.js";
import type { DatabaseDriver } from "@motebit/persistence";
import type { createLogger } from "./logger.js";
import { verificationKeyFor } from "./identity-keys.js";
import { sendIfOpen } from "./ws-send.js";

/** Commands the relay can answer from its own database. */
const RELAY_SIDE_COMMANDS = new Set(["balance", "deposits", "discover", "proposals"]);

/**
 * Commands that only an UNATTENDED runtime can meaningfully serve.
 *
 * Every surface of a motebit holds an open socket and handles
 * `command_request` — the phone, the web app, the desktop app, and the
 * daemon. For a read that is harmless: any of them can report state. For
 * these it is not. A halt sent to the phone that sent it would be
 * answered "this surface cannot be halted" while the daemon kept
 * running, and an approval decision sent to a surface with no queue
 * would be answered "no pending approval matching …" — both
 * indistinguishable from a genuine refusal, on exactly the commands
 * where a false negative is most costly.
 *
 * So these are routed to a peer announcing `unattended_runtime` — the
 * capability a surface announces only when it has actually wired the
 * durable halt and approval stores. `background` is not that signal:
 * the desktop app announces it and wires neither, so a halt routed by
 * `background` could be answered "this surface cannot be halted" while
 * the daemon kept running. If no such peer is connected the request
 * fails as undelivered, which is the honest answer: nothing was stopped
 * and nothing was decided.
 */
const UNATTENDED_RUNTIME_COMMANDS = new Set([
  "halt",
  "resume",
  "halt-status",
  "approvals",
  // The run ledger lives only where goals actually fire, so a `runs`
  // question answered by any other surface would say "no runs recorded"
  // about a motebit that had been working all night — the false empty
  // this routing exists to prevent.
  "runs",
]);

/** The subset of the above that can CHANGE something. See the 404 copy. */
const MUTATING_UNATTENDED_COMMANDS = new Set(["halt", "resume", "approvals"]);

/**
 * The subset whose answer is a per-machine DATABASE, not a per-motebit
 * fact — so which runtime answers changes what the answer is.
 *
 * A halt or a resume is the same act wherever it lands. An approval
 * queue and a run ledger are local records: a laptop's ledger answered
 * from a VPS is a different, and wrong, answer. Keyed by that property
 * rather than by "is unattended", which is why adding `runs` to the set
 * above without this said "each with its own approval queue" about a
 * question with no queue in it.
 *
 * `halt-status` reads a local store too and is deliberately NOT here.
 * It would be the same reasoning, and it is the wrong PR for it: on a
 * two-machine motebit `halt` still delivers to one of them, so refusing
 * the status leaves a phone able to stop the motebit and unable to see
 * what stopped — strictly worse than the false negative it replaces,
 * and a change to an already-shipped verb from an increment that only
 * adds a read. The multi-machine story is one problem, delivery and
 * status together, and it belongs to issue #681 behind the harness.
 * This set gains exactly one member here: `runs`, this increment's own.
 */
const PER_MACHINE_DATABASE_COMMANDS = new Set(["approvals", "runs"]);

/**
 * Verbs the relay REFUSES rather than deliver to one machine of several.
 *
 * A halt is written to the halt store of the machine that receives it,
 * and that store is local — nothing replicates it. So first-wins
 * delivery to a sovereign with a daemon on a laptop and a worker on a
 * VPS stops one of them and answers with that one's acknowledgement,
 * which reads as "stopped" for a motebit that is still working. That is
 * the worst thing this vocabulary can do, so it is refused instead:
 * saying "I cannot do this from here" is survivable, saying "stopped"
 * about a motebit that is running is not.
 *
 * REACHING every machine is the right answer and is NOT what this is.
 * It was built (issue #681) and withdrawn after five review rounds: a
 * broadcast has to gather answers instead of racing them, name the
 * machines that stayed silent, decline to synthesize a verdict the
 * relay is not the authority on, and carry a status that a partial
 * result cannot be mistaken for success — and each round found another
 * face of that I had not seen. The whole story also needs `halt-status`
 * composed (#687), or a sovereign can stop their motebit and not see
 * what stopped.
 *
 * It costs nothing today: no motebit has unattended runtimes on two
 * machines until the installer ships (#685). That is exactly why the
 * refusal is affordable and why the broadcast is worth building whole,
 * once, against the multi-runtime harness rather than under review
 * pressure.
 */
const REFUSE_ON_MANY_MACHINES = new Set(["halt", "resume"]);

/**
 * The capability a command's answer actually depends on.
 *
 * `runs` needs the RECORD, not the ability to act. `motebit serve`
 * announces `unattended_runtime` truthfully — it runs unattended work
 * and can be stopped — but the work it runs is relay-dispatched tasks,
 * not goal runs, so on its own machine its database holds no run rows
 * and it answered "No runs recorded yet" about a motebit that had
 * worked all night. The many-machine refusal only catches that when
 * every peer declared a device id; routing by the record catches it
 * always.
 */
function requiredCapability(command: string): string {
  return command === "runs" ? "run_ledger" : "unattended_runtime";
}

/**
 * What is missing, named as the thing the question needed — and how to
 * fix it when the cause is a version skew rather than an absence.
 *
 * The relay auto-deploys on merge and installed CLIs update on their
 * own schedule, so for a while every connected daemon runs unattended
 * work and announces no `run_ledger`. `runs` gets no legacy fallback on
 * purpose — guessing a peer for a question whose answer IS that peer's
 * database is the false empty this routing exists to stop — but a 404
 * that names neither the cause nor the remedy leaves a person staring
 * at a healthy daemon.
 */
function noPeerReason(command: string): string {
  return command === "runs"
    ? "No runtime that keeps a run ledger is connected — a daemon older than this feature runs unattended work but does not announce one, so update it (npm i -g motebit@latest) and reconnect"
    : "No unattended runtime is connected";
}

/**
 * Commands that require the agent's runtime (forwarded via WebSocket) —
 * the protocol's list, the same one a requester seals by.
 *
 * `halt`, `resume` and `approvals` mutate. Safe to forward because the
 * envelope is signed by the agent's OWN identity key — the caller already
 * holds sovereign authority, so what these add is reach, not privilege.
 * The relay still never decides: it forwards the envelope verbatim and the
 * runtime re-verifies fail-closed before acting.
 */
const RUNTIME_SIDE_COMMANDS = new Set(AGENT_COMMAND_RUNTIME_VERBS);

/** Informational commands that need no runtime or relay. */
const INFO_COMMANDS: Record<string, string> = {
  withdraw: "Withdrawals require the CLI for secure signing. Run: motebit withdraw",
  delegate:
    "Delegation happens transparently during conversation when connected to a relay. " +
    "To delegate manually, use the CLI: motebit delegate",
  propose: "Collaborative proposals require the CLI. Run: motebit propose",
};

/**
 * Who may answer a delivered command: the delivered peer's STABLE identity,
 * chosen in this order (#691 item 6):
 *  - `device` — the peer DECLARED a device id D: a socket declaring D may
 *    answer (its own reconnect included), and so may one that declares
 *    nothing but whose signed token's `did` is D (the same runtime
 *    reconnecting undeclared);
 *  - `did` — it declared none but authenticated with a signed token: only a
 *    socket whose token carried the same `did`;
 *  - `motebit` — neither (master token, device auth off): any socket of the
 *    motebit may answer, as on main (which also let other motebits' sockets
 *    answer — that part is closed), so no answer main accepted is lost.
 * A relay-made device id (the one invented per connection for a peer that
 * declared none) is NEVER a key: it changes on every reconnect, so binding
 * to it would refuse the runtime's own answer on its new socket.
 *
 * Not covered, deliberately — two transitions whose answer is refused:
 *  - signed → master token: a runtime delivered to under a signed token
 *    that reconnects under the master token (no declared id, no `did`);
 *  - declared → undeclared WITHOUT a matching `did`: a runtime that declared
 *    D and reconnects declaring nothing, under a token whose `did` is not D.
 * No shipped client makes either transition mid-run; each costs a 504 at
 * the deadline, never a wrong answer.
 */
export type AnswerKey =
  { kind: "device"; deviceId: string } | { kind: "did"; did: string } | { kind: "motebit" };

/** The answering socket, as its handler knows it — never fields of the frame. */
export interface CommandResponseOrigin {
  motebitId: string;
  /** The device id the socket DECLARED, or null (never a relay-made one). */
  declaredDeviceId: string | null;
  /** The `did` of the signed token that admitted the socket, or null. */
  authenticatedDid: string | null;
}

/** The stable identity of a delivered peer; see `AnswerKey`. */
export function answerKeyOf(peer: ConnectedDevice): AnswerKey {
  if (peer.deviceIdDeclared === true) return { kind: "device", deviceId: peer.deviceId };
  if (peer.authenticatedDid != null) return { kind: "did", did: peer.authenticatedDid };
  return { kind: "motebit" };
}

function answersFor(key: AnswerKey, from: CommandResponseOrigin): boolean {
  switch (key.kind) {
    case "device":
      return (
        from.declaredDeviceId === key.deviceId ||
        (from.declaredDeviceId == null && from.authenticatedDid === key.deviceId)
      );
    case "did":
      return from.authenticatedDid === key.did;
    case "motebit":
      return true;
  }
}

/**
 * A first-wins request waiting for its runtime's `command_response`.
 *
 * The map is module-scoped because `handleCommandResponse` is a module
 * export (the CLI's multi-runtime harness answers through it). Nothing
 * PER RELAY lives in module state: each entry carries its own deadline
 * timer armed from the route closure (#691 item 5), the relay that owns it
 * (so a relay's `close()` settles only its own), the motebit it was sent to
 * and the stable identity allowed to answer (item 6), and whether the
 * delivered socket has since left (item 4). Ids are fresh UUIDs, so two
 * relays in one process never share an entry.
 */
interface PendingCommand {
  /** The route registration (one per relay) that created this entry. */
  owner: object;
  /** The motebit the request was sent to — only its sockets may answer. */
  motebitId: string;
  /** The one socket the frame went to; null until `sendToOne` tries one. */
  deliveredTo: ConnectedDevice | null;
  /** Who may answer, fixed when the frame is sent; null until then. */
  answerKey: AnswerKey | null;
  /**
   * Set when the delivered socket closed or was retired. Informative only:
   * the request still waits for the deadline and any valid answer wins —
   * the runtime answers on whatever socket is current, which after a sleep
   * or a flap is a new one.
   */
  closedAfterDelivery: boolean;
  resolve: (result: unknown) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingCommands = new Map<string, PendingCommand>();

/** Production deadline for a runtime's answer. A relay may pass its own. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * No answer came, and the socket the command was delivered to had closed or
 * been retired before the deadline — or the relay itself shut down. Still a
 * "delivered, no answer" 504: the runtime may have acted before it went.
 */
export class CommandConnectionClosedError extends Error {
  constructor() {
    super("The runtime's connection closed after the command was delivered");
    this.name = "CommandConnectionClosedError";
  }
}

export interface CommandRouteDeps {
  app: Hono;
  db: DatabaseDriver;
  connections: Map<string, ConnectedDevice[]>;
  logger: ReturnType<typeof createLogger>;
  /**
   * How long a forwarded command waits for the runtime's answer. Held by
   * THIS route's closure and passed into every forward, never written to
   * module state — the last relay built in a process must not set the
   * deadline for all of them (#691 item 5). Default 30 s.
   */
  commandTimeoutMs?: number;
}

/** What the relay needs back from its command routes. */
export interface CommandRoutesHandle {
  /**
   * Settle every request THIS relay still has pending as
   * `closed_after_delivery`, at once — the relay is going away, so no answer
   * can arrive. Returns how many were settled.
   */
  settleAllPending(): number;
}

export function registerCommandRoutes(deps: CommandRouteDeps): CommandRoutesHandle {
  const { app, db, connections } = deps;
  const deadlineMs = deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const owner = {};

  /** @internal */
  app.post("/api/v1/agents/:motebitId/command", async (c) => {
    const motebitId = c.req.param("motebitId");
    const body: Record<string, unknown> = await c.req.json();

    if (typeof body.command !== "string" || body.command === "") {
      throw new HTTPException(400, { message: "Missing 'command' field" });
    }

    const command = body.command;
    const args = typeof body.args === "string" ? body.args : undefined;
    // Exactly one of `args` / `sealed_args`; the envelope's audience says
    // which, and the verifier below holds the frame to it.
    if (body.sealed_args !== undefined && typeof body.sealed_args !== "string") {
      throw new HTTPException(400, { message: "'sealed_args' must be a string" });
    }
    const sealedArgs = body.sealed_args;
    // `args: null` is absent (the payload normalizes absent args to null),
    // exactly as the responder reads it; any other `args` beside
    // `sealed_args` is refused.
    if (sealedArgs !== undefined && body.args !== undefined && body.args !== null) {
      throw new HTTPException(400, {
        message: "A command carries exactly one of 'args' and 'sealed_args'",
      });
    }

    // --- Signed-request-envelope verification (fail-closed ingress) ---
    // Defense in depth: the relay rejects what it can already see is
    // invalid, but the consuming surface's own verification is the
    // invariant — the envelope is forwarded verbatim below.
    const registered = db
      .prepare("SELECT public_key FROM agent_registry WHERE motebit_id = ?")
      .get(motebitId) as { public_key: string } | undefined;
    // Holder, else main's registry read (§5f verification reader).
    const commandKey = verificationKeyFor(db, motebitId, registered?.public_key);
    if (commandKey === null) {
      throw new HTTPException(401, {
        message: "Unknown agent identity — no registered public key to verify the command against",
      });
    }
    const verdict = await verifyAgentCommandEnvelope({
      envelope: body.envelope,
      command,
      ...(args !== undefined ? { args } : {}),
      ...(sealedArgs !== undefined ? { sealedArgs } : {}),
      motebitId,
      identityPublicKey: commandKey,
    });
    if (!verdict.ok) {
      throw new HTTPException(401, { message: verdict.reason });
    }
    const sealed = verdict.sealed === true;

    // --- Informational commands (no runtime or relay needed) ---
    if (command in INFO_COMMANDS) {
      return c.json({ summary: INFO_COMMANDS[command] });
    }

    // --- Relay-side commands (answered from DB) ---
    if (RELAY_SIDE_COMMANDS.has(command)) {
      try {
        const result = executeRelaySideCommand(db, motebitId, command);
        return c.json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HTTPException(500, { message: `Command failed: ${msg}` });
      }
    }

    // --- Runtime-side commands (forward to connected agent) ---
    if (RUNTIME_SIDE_COMMANDS.has(command)) {
      const peers = connections.get(motebitId);
      if (!peers || peers.length === 0) {
        return c.json({ summary: "Agent not connected." }, 404);
      }

      try {
        const result = await forwardCommandToAgent(
          peers,
          command,
          sealed ? { sealed_args: sealedArgs } : { args },
          body.envelope,
          { owner, motebitId, deadlineMs },
        );
        return c.json(result);
      } catch (err: unknown) {
        // A typed rejection already says what happened and with what
        // status — re-wrapping it as a 500 would turn "nothing was
        // delivered" into "the relay broke", and a consent surface
        // cannot tell those apart.
        if (err instanceof HTTPException) throw err;
        // Delivered, no answer by the deadline, and the connection it went
        // to had gone — or the relay is shutting down (#691 item 4). 504, the
        // status every client already reads as "DELIVERED, no answer" — the
        // honest reading here, since the runtime may have acted before its
        // connection went. A 502 would be read by the CLI
        // as "not delivered … nothing has been stopped", which is exactly
        // the untruth a halt surface must never print. `outcome` is the
        // additive, machine-readable difference from the deadline 504; a
        // client that ignores it still reads "delivered, no answer".
        if (err instanceof CommandConnectionClosedError) {
          return c.json(
            {
              summary: MUTATING_UNATTENDED_COMMANDS.has(command)
                ? "Delivered, then the runtime's connection closed before it answered — whether it acted is unknown, so this is neither a confirmation nor a report that nothing was stopped or decided."
                : "Delivered, then the runtime's connection closed before it answered — there is no answer, and this is not a report that nothing happened.",
              outcome: "closed_after_delivery",
            },
            504,
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "Command timed out") {
          return c.json({ summary: "Agent did not respond in time.", outcome: "silent" }, 504);
        }
        throw new HTTPException(500, { message: `Command failed: ${msg}` });
      }
    }

    // --- MCP (surface-specific, not supported remotely) ---
    if (command === "mcp") {
      return c.json({
        summary: "MCP server listing is surface-specific and not available remotely.",
      });
    }

    throw new HTTPException(400, { message: `Unknown command: ${command}` });
  });

  // --- Handle command_response messages from WebSocket ---
  // This is called from the WebSocket onMessage handler in websocket.ts
  /** @internal */
  app.get("/__internal/noop", (c) => c.text("ok")); // placeholder to keep Hono happy

  return {
    settleAllPending: () => {
      let settled = 0;
      for (const [commandId, pending] of pendingCommands) {
        if (pending.owner !== owner) continue;
        clearTimeout(pending.timer);
        pendingCommands.delete(commandId);
        pending.reject(new CommandConnectionClosedError());
        settled += 1;
      }
      return settled;
    },
  };
}

/**
 * Called by the WebSocket message handler when an agent sends a
 * command_response. Resolves the pending Promise so the HTTP handler can
 * return the result — but only for an answer that arrived on a socket of
 * the motebit the request was SENT to, presenting the delivered peer's
 * stable identity (`AnswerKey`, #691 item 6). The command id is an
 * unguessable UUID, but one map spans every motebit on this relay, and an
 * id is not a relationship: an answer from another motebit is always
 * refused. An answer from another device of the same motebit is refused
 * when the delivered peer has a declared device id or a token `did`; with a
 * motebit-only key (master token, device auth off) any socket of the
 * motebit may answer, as on main. A refused answer leaves the request
 * waiting.
 *
 * `from` is required, so a caller cannot forget it: an answer with no
 * origin is not an answer to anyone. Its fields are the SOCKET's, never the
 * frame's.
 */
export function handleCommandResponse(
  commandId: string,
  result: unknown,
  from: CommandResponseOrigin,
): "settled" | "no_pending" | "foreign_motebit" | "foreign_device" {
  const pending = pendingCommands.get(commandId);
  if (!pending) return "no_pending";
  if (pending.motebitId !== from.motebitId) return "foreign_motebit";
  if (pending.answerKey == null || !answersFor(pending.answerKey, from)) return "foreign_device";
  clearTimeout(pending.timer);
  pendingCommands.delete(commandId);
  pending.resolve(result);
  return "settled";
}

/**
 * A peer left — its socket closed, or it was retired when the credential
 * that admitted it ended. Every request delivered to it is MARKED, and
 * nothing is settled: the runtime can still answer on its reconnect, and a
 * valid answer before the deadline wins with its real result. Settling
 * early would lose an answer main returned (#812 round 2). The mark only
 * decides which 504 the deadline gives (`closed_after_delivery` instead of
 * `silent`). Returns how many were marked.
 */
export function markCommandsDeliveredTo(peer: ConnectedDevice): number {
  let marked = 0;
  for (const pending of pendingCommands.values()) {
    if (pending.deliveredTo == null || pending.deliveredTo.ws !== peer.ws) continue;
    if (pending.closedAfterDelivery) continue;
    pending.closedAfterDelivery = true;
    marked += 1;
  }
  return marked;
}

// --- WebSocket forwarding ---

/**
 * The ONE delivery rule for a single-use frame: deliver to exactly one
 * OPEN socket — the one main picks, with a single substitution (#691 items
 * 1 and 2). Returns the peer it went to, or null when none would take it.
 *
 * Main's pick is the first candidate, in `connections` order (append order:
 * a peer is pushed when its connection is finalized), whose `readyState` is
 * OPEN and whose `send` does not throw. That order is kept exactly, because
 * every reordering ACROSS peer kinds lost an answer main returns (#812,
 * #815). For undeclared peers the newest socket is not the live one: web
 * and desktop attach their command handler only to their original adapter,
 * a token refresh disconnects that adapter, and every later refreshed
 * socket stays open and deaf — so after the first refresh they answer no
 * command at all (pre-existing, #816), and moving the frame to a newer
 * socket of theirs would only move it onto a deaf one. And a newer verified
 * socket can be a half-open one while an older phone or daemon is live.
 *
 * The one substitution: when main's pick is a VERIFIED peer (declared device
 * id === its signed token's `did`), it is swapped for the NEWEST open
 * verified socket of the SAME device id. That is the same machine's
 * reconnect: there is no ping/pong reaper, so after a sleep or a flap a
 * daemon's old socket can still read OPEN, half-open, beside the live one,
 * and main sent the frame into the dead one (item 1). Never across device
 * ids, never for an unverified pick. Which of a verified and a declared-only
 * peer should win is #810's question, not this function's.
 *
 * No fall-through on SILENCE — deliberately. The envelope is single-use per
 * machine: the daemon's replay guard (`handleRelayCommandFrame`, keyed on
 * the envelope signature, shared by `motebit run` and `motebit serve`)
 * refuses a second delivery as a replay rather than de-duplicating it by
 * command id, and the desktop app shares the daemon's device id without
 * sharing that guard. So a second socket would either answer "rejected:
 * replay" — which first-wins would take as THE answer while the first
 * executor had in fact acted — or execute a second time. Neither is
 * at-most-once with a truthful answer, so a frame goes to one socket, and
 * silence is reported as silence.
 *
 * A CLOSED socket does not throw — it swallows. `ws@8` only throws from
 * `send` while CONNECTING; on CLOSING or CLOSED it calls `sendAfterClose`
 * and returns silently. So `readyState` is asked first (a try/catch alone
 * once counted a stale connection as a delivery). The catch stays for the
 * CONNECTING case, which does throw.
 */
export function sendToOne(
  candidates: ConnectedDevice[],
  payload: string,
  // Told which peer is being tried BEFORE its `send`, and `null` if that send
  // throws. The relay's contract is that an answer is matched against the
  // delivered peer from the moment the frame leaves: a peer that answers
  // inside `send` itself (in process — the CLI harness does, on its
  // empty-key rejection) must meet a filled record, not an empty one.
  onAttempt?: (peer: ConnectedDevice | null) => void,
): ConnectedDevice | null {
  const trySend = (peer: ConnectedDevice): boolean => {
    onAttempt?.(peer);
    // The shared send primitive (#811). Every `peer` reaching here was just
    // read OPEN, so its own OPEN check changes no selection; a throw
    // (CONNECTING) reads as not handed off, as before.
    if (sendIfOpen(peer.ws, payload)) return true;
    onAttempt?.(null);
    return false;
  };
  for (const peer of candidates) {
    if (peer.ws.readyState !== 1) continue;
    // Main would send to `peer`. A verified pick goes to its own machine's
    // newest open verified socket instead (often itself).
    const target = peer.deviceIdVerified === true ? newestVerifiedOf(candidates, peer) : peer;
    if (trySend(target)) return target;
    if (target !== peer && trySend(peer)) return peer;
  }
  return null;
}

/** The newest OPEN verified candidate declaring `pick`'s device id (else `pick`). */
function newestVerifiedOf(candidates: ConnectedDevice[], pick: ConnectedDevice): ConnectedDevice {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const peer = candidates[i]!;
    if (
      peer.deviceIdVerified === true &&
      peer.deviceId === pick.deviceId &&
      peer.ws.readyState === 1
    ) {
      return peer;
    }
  }
  return pick;
}

async function forwardCommandToAgent(
  peers: ConnectedDevice[],
  command: string,
  // Exactly one, chosen by the envelope's audience: a sealed frame carries
  // `sealed_args` and no `args`.
  argument: { args: string | undefined } | { sealed_args: string | undefined },
  // Forwarded VERBATIM — the consuming surface re-verifies fail-closed.
  envelope: unknown,
  // From the route closure: which relay, who the request is for, and this
  // relay's deadline.
  target: { owner: object; motebitId: string; deadlineMs: number },
): Promise<unknown> {
  const commandId = crypto.randomUUID();
  const sealed = "sealed_args" in argument;
  const payload = JSON.stringify({
    type: "command_request",
    id: commandId,
    command,
    ...argument,
    envelope,
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(commandId);
      // Which 504: the delivered socket had gone, or it simply stayed silent.
      reject(
        pending.closedAfterDelivery
          ? new CommandConnectionClosedError()
          : new Error("Command timed out"),
      );
    }, target.deadlineMs);

    const pending: PendingCommand = {
      owner: target.owner,
      motebitId: target.motebitId,
      deliveredTo: null,
      answerKey: null,
      closedAfterDelivery: false,
      resolve,
      reject,
      timer,
    };
    pendingCommands.set(commandId, pending);

    // For most commands any connected surface can answer. For the
    // unattended-runtime set, only a peer that actually runs unattended
    // work can — see UNATTENDED_RUNTIME_COMMANDS.
    const needed = requiredCapability(command);
    const unattended = peers.filter((p) => p.capabilities?.includes(needed) === true);
    let candidates: ConnectedDevice[];
    let emptyReason: string;

    if (!UNATTENDED_RUNTIME_COMMANDS.has(command)) {
      candidates = peers;
      emptyReason = "No reachable device";
    } else if (unattended.length > 0) {
      // One machine may announce this twice — `motebit run` and
      // `motebit serve` are two executors sharing one device id and one
      // database, so either can answer for both and first-wins is
      // harmless. Two DEVICES is a different fact: a worker running on
      // another machine has its own database, so it would answer
      // `/pending` with "No pending approvals" while the laptop daemon
      // held a real one — a false empty, which is the answer this whole
      // block exists to prevent. Refuse rather than pick.
      //
      // Only peers that DECLARED an id can be grouped. The relay invents
      // one per connection for peers that did not, so counting those
      // would read one machine's two processes as two machines — and a
      // reconnect racing a not-yet-observed close as a third — refusing
      // every remote halt in exactly the configuration this arc is for.
      // Undeclared means unknown, and unknown falls back to delivering
      // rather than to refusing: a first-wins answer from a peer that
      // shares the database is right, and this is the same machine in
      // every deployment that exists today.
      const declared = unattended.filter((p) => p.deviceIdDeclared === true);
      const devices = new Set(declared.map((p) => p.deviceId));
      const allDeclared = declared.length === unattended.length;
      // ...and the refusal belongs to the commands whose answer IS a
      // per-machine record, because the reasoning above is about local
      // databases, not about being unattended.
      //
      // A halt delivered to either machine is truthful: the
      // acknowledgement is per executor and says what THAT executor
      // stopped, and the halt is durable state the other machine's
      // executor honors on its own next tick. Refusing it bought
      // nothing and cost everything — a sovereign running the daemon on
      // a laptop and the worker on a VPS got 404 "run this command on
      // the machine you mean" for every remote halt, which is unusable
      // advice for someone away from both machines. That is precisely
      // the situation this arc exists for, so the guard was breaking
      // the feature to protect a different one.
      const perMachineRecord = PER_MACHINE_DATABASE_COMMANDS.has(command);
      const wouldStopOne = REFUSE_ON_MANY_MACHINES.has(command);
      const manyMachines = (perMachineRecord || wouldStopOne) && allDeclared && devices.size > 1;
      candidates = manyMachines ? [] : unattended;
      emptyReason = !manyMachines
        ? noPeerReason(command)
        : wouldStopOne
          ? // Different sentence from the records one: nothing here is
            // about which database answers. Delivering to one machine
            // would STOP one and leave the other working, under the
            // stopped one's acknowledgement — a record that says the
            // motebit stopped while it is still running.
            `This motebit has unattended runtimes on ${devices.size} different machines, and a halt is written where it lands — delivering to one would stop that machine and answer as though the motebit had stopped, while the other kept working. Run this on each machine, or stop the runtime you do not want. Reaching every machine at once is tracked in issue #681`
          : `This motebit has unattended runtimes on ${devices.size} different machines, each with its own records, so the relay cannot choose one — run this command on the machine you mean, or stop the runtime you do not`;
    } else if (command !== "approvals") {
      // Everything but `approvals` gets no fallback: a daemon too old to
      // announce the capability is too old to honor a halt or to hold a
      // run ledger, and "not delivered" is the truth there.
      candidates = [];
      emptyReason = noPeerReason(command);
    } else {
      // The relay auto-deploys on merge; installed CLIs update on their
      // own schedule. Every daemon older than this change announces
      // `background` and not `unattended_runtime`, so filtering strictly
      // would 404 the phone's `/pending`, `/approve` and `/deny` against
      // a perfectly healthy daemon from the moment this ships.
      //
      // The fallback is only safe while it is UNAMBIGUOUS. The desktop
      // app announces exactly the same five capabilities as the daemon,
      // so with both connected there is no signal here that tells them
      // apart — and sending `/approve ap-1234` to the desktop app gets
      // back "no pending approval matching ap-1234", which a person
      // cannot distinguish from the daemon genuinely refusing. A false
      // refusal on the consent vocabulary is worse than an undelivered
      // one, so more than one legacy candidate is refused rather than
      // guessed between.
      //
      // REMOVE the fallback once the halt-capable CLI is the published
      // minimum — tracked with the arc, not left to rot here.
      const legacy = peers.filter((p) => p.capabilities?.includes("background") === true);
      candidates = legacy.length === 1 ? legacy : [];
      emptyReason =
        legacy.length > 1
          ? "More than one connected surface could answer and none announces unattended_runtime, so the relay cannot tell the daemon from a desktop app — update the daemon (npm i -g motebit@latest) and reconnect"
          : "No unattended runtime is connected";
    }

    // A sealed request goes only to a peer that announced it can open one.
    // An older responder would refuse it on audience anyway (that is the
    // safety); this turns a 504 after the deadline into an immediate,
    // honest "nothing was delivered" (that is the user experience).
    if (sealed && candidates.length > 0) {
      const sealedCapable = candidates.filter(
        (p) => p.capabilities?.includes(AGENT_COMMAND_SEALED_CAPABILITY) === true,
      );
      if (sealedCapable.length === 0) {
        clearTimeout(timer);
        pendingCommands.delete(commandId);
        reject(new HTTPException(404, { message: AGENT_COMMAND_REFUSALS.device_needs_update }));
        return;
      }
      candidates = sealedCapable;
    }

    if (candidates.length === 0) {
      clearTimeout(timer);
      pendingCommands.delete(commandId);
      // 404, not 500: "nothing was delivered" is the honest reading a
      // consent surface must be able to show, and clients distinguish
      // not-connected from server fault by status.
      reject(
        new HTTPException(404, {
          message: !UNATTENDED_RUNTIME_COMMANDS.has(command)
            ? emptyReason
            : MUTATING_UNATTENDED_COMMANDS.has(command)
              ? // Only a verb that could have CHANGED something gets the
                // reassurance that nothing was changed. Saying "nothing
                // was stopped or decided" about a read-only question
                // answers something nobody asked, and implies an attempt
                // that was never made.
                `${emptyReason} — nothing was delivered, so nothing was stopped or decided`
              : `${emptyReason} — nothing was delivered, so this is not a report that nothing happened`,
        }),
      );
      return;
    }

    // One delivery rule, shared: main's pick, a verified pick swapped for its
    // own machine's newest socket, no fall-through on silence. See `sendToOne`.
    const deliveredTo = sendToOne(candidates, payload, (peer) => {
      pending.deliveredTo = peer;
      pending.answerKey = peer == null ? null : answerKeyOf(peer);
    });
    const sent = deliveredTo != null;

    if (!sent) {
      clearTimeout(timer);
      pendingCommands.delete(commandId);
      // 404, like the no-candidate path above, and for the same reason.
      // Every send throwing means the socket is dead but not yet reaped
      // — the ordinary case moments after a daemon dies — so nothing
      // was delivered. A plain Error falls through to a 500, and both
      // clients special-case only 401/404/503/504, so the phone showed
      // a bare "500:" for a halt that demonstrably did not land: the
      // relay looking broken instead of the command looking undelivered.
      reject(
        new HTTPException(404, {
          // Split like its sibling above.
          message: !UNATTENDED_RUNTIME_COMMANDS.has(command)
            ? "No reachable device"
            : MUTATING_UNATTENDED_COMMANDS.has(command)
              ? "The runtime's connection is gone — nothing was delivered, so nothing was stopped or decided"
              : "The runtime's connection is gone — nothing was delivered, so this is not a report that nothing happened",
        }),
      );
    }
  });
}

// --- Relay-side command execution ---

interface CommandResult {
  summary: string;
  detail?: string;
  data?: Record<string, unknown>;
}

function executeRelaySideCommand(
  db: DatabaseDriver,
  motebitId: string,
  command: string,
): CommandResult {
  switch (command) {
    case "balance": {
      const row = db
        .prepare(
          "SELECT balance, pending_allocations, currency FROM virtual_accounts WHERE motebit_id = ?",
        )
        .get(motebitId) as
        { balance: number; pending_allocations: number; currency: string } | undefined;
      if (!row) return { summary: "No account found." };
      return {
        summary: `Balance: ${row.balance} ${row.currency ?? "USDC"}. Pending: ${row.pending_allocations ?? 0}`,
        data: { balance: row.balance, pending: row.pending_allocations, currency: row.currency },
      };
    }

    case "deposits": {
      const rows = db
        .prepare(
          "SELECT amount, created_at, type FROM ledger_entries WHERE motebit_id = ? AND type = 'deposit' ORDER BY created_at DESC LIMIT 10",
        )
        .all(motebitId) as Array<{ amount: number; created_at: string; type: string }>;
      if (rows.length === 0) return { summary: "No deposits yet." };
      const lines = rows.map(
        (d) => `${new Date(d.created_at).toLocaleDateString()} — ${d.amount} USDC`,
      );
      return {
        summary: `${rows.length} recent deposits`,
        detail: lines.join("\n"),
        data: { deposits: rows },
      };
    }

    case "discover": {
      const rows = db
        .prepare(
          "SELECT motebit_id, capabilities FROM agent_listings WHERE active = 1 ORDER BY last_seen DESC LIMIT 15",
        )
        .all() as Array<{ motebit_id: string; capabilities: string }>;
      if (rows.length === 0) return { summary: "No agents found on relay." };
      const agents = rows.map((r) => ({
        motebit_id: r.motebit_id,
        capabilities: r.capabilities ? (JSON.parse(r.capabilities) as string[]) : [],
      }));
      const lines = agents.map(
        (a) => `${a.motebit_id.slice(0, 8)}... — ${a.capabilities.join(", ") || "no caps"}`,
      );
      return {
        summary: `${agents.length} agents discovered`,
        detail: lines.join("\n"),
        data: { agents },
      };
    }

    case "proposals": {
      const rows = db
        .prepare(
          "SELECT proposal_id, status, goal, created_at FROM relay_proposals WHERE initiator_id = ? ORDER BY created_at DESC LIMIT 10",
        )
        .all(motebitId) as Array<{
        proposal_id: string;
        status: string;
        goal: string;
        created_at: number;
      }>;
      if (rows.length === 0) return { summary: "No active proposals." };
      const lines = rows.map(
        (p) => `${p.proposal_id.slice(0, 8)}... [${p.status}] — ${(p.goal ?? "").slice(0, 60)}`,
      );
      return {
        summary: `${rows.length} proposals`,
        detail: lines.join("\n"),
        data: { proposals: rows },
      };
    }

    default:
      return { summary: `Unknown relay command: ${command}` };
  }
}
