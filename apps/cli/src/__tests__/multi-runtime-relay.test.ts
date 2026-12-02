/**
 * The arc's own sentences, asserted against two real runtimes.
 *
 * Every one of these is a defect a review round found by READING,
 * because nothing in the repo could express it as a failing test: the
 * relay's tests used peers whose `send` recorded a payload, which
 * proves the relay chose a peer and nothing about what the peer did.
 * Here both ends are real — real envelope verification, real replay
 * guard, real command layer, a halt store per process.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createSyncRelay } from "@motebit/relay";
import type { SyncRelay } from "@motebit/relay";
import { generateKeypair, bytesToHex, signAgentCommandEnvelope } from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";
import { deriveCommandFrameKey, prepareAgentCommandRequest } from "@motebit/encryption";
import {
  assertWireHealthy,
  attachRuntime,
  resetHarness,
  standUpMotebit,
} from "./multi-runtime-harness.js";

const AUTH = { "Content-Type": "application/json", Authorization: "Bearer test-token" };

let relay: SyncRelay;
let keys: KeyPair;
let motebitId: string;
let pubHex: string;
let commandKey: Uint8Array;

/** The harness deps: this motebit's runtime holds its command-frame key. */
const H = () => ({ relay, motebitId, identityPublicKey: pubHex, commandKey });

/**
 * A phone asking, the way the consent root actually asks: a runtime verb
 * SEALED (spec/signed-request-envelope-v1.md §11). `body` is what the
 * phone shows — the opened answer, or the refusal in its own words — and
 * `wire` is the HTTP body that crossed the relay.
 */
async function ask(command: string, args?: string) {
  const req = await prepareAgentCommandRequest({
    command,
    ...(args != null ? { args } : {}),
    motebitId,
    identityPrivateKey: keys.privateKey,
  });
  const res = await relay.app.request(`/api/v1/agents/${motebitId}/command`, {
    method: "POST",
    headers: AUTH,
    body: JSON.stringify(req.body),
  });
  const wire = await res.text();
  if (res.status !== 200) {
    return { status: res.status, body: JSON.parse(wire) as Record<string, unknown>, wire };
  }
  const reply = await req.readReply(JSON.parse(wire));
  const body = (reply.kind === "result" ? reply.result : reply) as Record<string, unknown>;
  return { status: res.status, body, wire };
}

/** One sealed frame, as the relay would forward it, for hand delivery. */
async function sealedFrame(command: string, args?: string): Promise<string> {
  const req = await prepareAgentCommandRequest({
    command,
    ...(args != null ? { args } : {}),
    motebitId,
    identityPrivateKey: keys.privateKey,
  });
  return JSON.stringify({ type: "command_request", id: crypto.randomUUID(), ...req.body });
}

beforeEach(async () => {
  resetHarness();
  relay = await createSyncRelay({
    apiToken: "test-token",
    x402: {
      payToAddress: "0x0000000000000000000000000000000000000000",
      network: "eip155:84532",
      testnet: true,
    },
    drainGraceMs: 10,
    // The deadline is the only bound now — there is no grace window to
    // shorten — so the silent-machine paths would cost 30s each at the
    // production value. Same motivation as `drainGraceMs`.
    // The harness registers on 127.0.0.1 — the local-development
    // allowance. Production keeps the default: globally-routable only.
    allowPrivateEndpoints: true,
  });
  keys = await generateKeypair();
  pubHex = bytesToHex(keys.publicKey);
  commandKey = deriveCommandFrameKey(keys.privateKey);
  ({ motebitId } = await standUpMotebit(relay, pubHex));
});

afterEach(async () => {
  await relay.close();
  // The wire, not the subject. A silently broken loop makes every
  // assertion above prove less than it appears to.
  assertWireHealthy();
});

describe("two runtimes, one relay — what a frame actually does", () => {
  it("a halt from the phone reaches the daemon and STOPS it", async () => {
    // The arc's central sentence, and it had never been asserted
    // end-to-end: an envelope minted by the consent root, routed by the
    // relay, verified by the runtime, written to that runtime's halt
    // store, and acknowledged by the executor that stopped.
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime", "run_ledger"],
    });

    const { status, body } = await ask("halt");
    expect(status).toBe(200);
    expect(JSON.stringify(body)).toMatch(/stop requested/i);

    // Not the relay's word — the runtime's own store.
    const active = daemon.runtime.halts?.listActive(motebitId) ?? [];
    expect(active).toHaveLength(1);
    expect(active[0]?.origin).toBe("remote");
  });

  it("the SAME envelope replayed is refused by the runtime, not the relay", async () => {
    // Fail-closed at the authority, not at the transport. A relay that
    // forwarded a captured halt twice must not be able to act twice.
    attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId,
      identityPrivateKey: keys.privateKey,
    });
    const send = async (): Promise<unknown> => {
      const res = await relay.app.request(`/api/v1/agents/${motebitId}/command`, {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(req.body),
      });
      return res.json();
    };

    const first = await send();
    const second = await send();
    expect(JSON.stringify(await req.readReply(first))).toMatch(/stop requested/i);
    // The replay refusal is plaintext, content-free, from the closed set.
    expect(second).toEqual({ refused: "replay", summary: "command_request rejected: replay" });
  });

  it("two processes on ONE machine share a replay guard — so one frame, or the second refuses", async () => {
    // `motebit run` and `motebit serve` share `~/.motebit` and therefore
    // one guard. This is the fact that made a broadcast to every
    // CONNECTION wrong, and it is the reason delivery is per machine.
    const run = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const serve = attachRuntime(H(), {
      label: "serve",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });

    const { body } = await ask("halt");
    // Exactly one process received the frame under first-wins...
    expect(run.received.length + serve.received.length).toBe(1);
    // ...and it was not answered as a replay.
    expect(JSON.stringify(body)).not.toMatch(/replay/i);
    // Only the process that received it has the halt: nothing
    // replicates, which is the whole of issue #681 in one assertion.
    const stopped = [run, serve].filter(
      (r) => (r.runtime.halts?.listActive(motebitId) ?? []).length > 0,
    );
    expect(stopped).toHaveLength(1);
  });

  it("delivering ONE envelope to both processes makes the second refuse it as a replay", async () => {
    // The fact the harness exists to hold, and the reason delivery is
    // per machine rather than per connection.
    //
    // First-wins never exercises it — only one process is ever
    // delivered to, so every assertion above holds identically with a
    // per-process guard. This states it directly, the way a broadcast
    // will: one signed envelope, both processes, one shared guard.
    // Without it, issue #681 would be built against a harness that
    // agrees with the bug it is meant to prevent.
    const run = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const serve = attachRuntime(H(), {
      label: "serve",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });

    const frame = await sealedFrame("halt");
    // Sequenced, not raced: "the SECOND one refuses" is a statement
    // about order, and envelope verification is async.
    await run.deliver(frame);
    await serve.deliver(frame);

    expect(JSON.stringify(run.replied)).not.toMatch(/replay/i);
    expect(JSON.stringify(serve.replied)).toMatch(/replay/i);
    // And a machine's OWN halt is not what got refused: the first
    // process stopped.
    expect(run.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(1);
  });

  it("two processes on DIFFERENT machines each accept the same envelope", async () => {
    // The guard is per machine, not global — otherwise a broadcast
    // could never stop the second host at all, and the fix for #681
    // would be impossible rather than merely untested.
    const laptop = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const vps = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-2",
      capabilities: ["background", "unattended_runtime"],
    });
    const frame = await sealedFrame("halt");
    await laptop.deliver(frame);
    await vps.deliver(frame);

    expect(JSON.stringify(laptop.replied)).not.toMatch(/replay/i);
    expect(JSON.stringify(vps.replied)).not.toMatch(/replay/i);
    expect(laptop.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(1);
    expect(vps.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(1);
  });

  it("a dead socket beside a live one on the same machine does not lose the halt", async () => {
    // A stale-but-unreaped connection is the ordinary case moments
    // after a process dies. First-wins walks past it.
    const stale = attachRuntime(H(), {
      label: "stale",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
      socketIsDead: true,
    });
    const live = attachRuntime(H(), {
      label: "live",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });

    const { status } = await ask("halt");
    expect(status).toBe(200);
    expect(stale.received).toEqual([]);
    expect(live.received).toHaveLength(1);
    expect(live.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(1);
  });

  it("a halt is REFUSED on two machines rather than stopping one of them", async () => {
    // The halt store is local and nothing replicates it, so delivering
    // to one machine stops that one and answers with its
    // acknowledgement — a record saying the motebit stopped while the
    // other machine keeps working. Refusing is survivable; that is not.
    const laptop = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const vps = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-2",
      capabilities: ["background", "unattended_runtime"],
    });

    const { status, body } = await ask("halt");
    expect(status).toBe(404);
    const text = JSON.stringify(body);
    expect(text).toMatch(/2 different machines/i);
    // It says WHY, in terms of what would have gone wrong.
    expect(text).toMatch(/while the other kept working/i);
    // Neither machine was touched: a refusal that half-acted would be
    // worse than either choice.
    expect(laptop.received).toEqual([]);
    expect(vps.received).toEqual([]);
    expect(laptop.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
    expect(vps.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });

  it("a halt on ONE machine is delivered, unchanged — every deployment today", async () => {
    // The refusal is scoped to the configuration that does not exist
    // yet. A single-machine motebit must be exactly as it was.
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const { status } = await ask("halt");
    expect(status).toBe(200);
    expect(daemon.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(1);
  });

  it("two processes on ONE machine are still interchangeable, not refused", async () => {
    // `motebit run` and `motebit serve` share a device id. Counting
    // them as two machines would refuse every remote halt in the
    // ordinary single-host setup.
    const run = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const serve = attachRuntime(H(), {
      label: "serve",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const { status } = await ask("halt");
    expect(status).toBe(200);
    expect(run.received.length + serve.received.length).toBe(1);
  });

  it("`runs` goes to the ledger-holder, never to a task worker that can be stopped", async () => {
    // `motebit serve` announces `unattended_runtime` truthfully and
    // keeps no run rows. Asked anyway, it answered "No runs recorded
    // yet" about a motebit that had worked all night.
    const worker = attachRuntime(H(), {
      label: "serve",
      deviceId: "dev-2",
      capabilities: ["http_mcp", "unattended_runtime"],
    });
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime", "run_ledger"],
      configure: (rt) =>
        rt.setRunLedgerReader({
          listRecent: () => [],
          get: () => ({ kind: "missing" as const }),
        }),
    });

    await ask("runs");
    expect(daemon.received).toHaveLength(1);
    expect(worker.received).toEqual([]);
  });

  it("an envelope signed by another key is refused at the RUNTIME", async () => {
    // The relay verifies at ingress, but the runtime is the authority
    // and re-verifies fail-closed. Asserted from the runtime's side:
    // nothing was stopped.
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const impostor = await generateKeypair();
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId,
      identityPrivateKey: impostor.privateKey,
    });
    const res = await relay.app.request(`/api/v1/agents/${motebitId}/command`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify(req.body),
    });
    expect(res.status).not.toBe(200);
    // And delivered by hand, past the relay's ingress check: the runtime
    // refuses it itself.
    await daemon.deliver(
      JSON.stringify({ type: "command_request", id: crypto.randomUUID(), ...req.body }),
    );
    expect(daemon.replied).toEqual([
      { refused: "envelope_invalid", summary: "command_request rejected: envelope invalid" },
    ]);
    expect(daemon.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });

  it("a runtime with no identity key refuses rather than trusting the relay", async () => {
    // `motebit serve` carried this guard and the daemon's copy did not.
    // It is structural in the shared handler now, so assert it holds
    // from the outside.
    const daemon = attachRuntime(
      { relay, motebitId, identityPublicKey: "", commandKey },
      {
        label: "run",
        deviceId: "dev-1",
        capabilities: ["background", "unattended_runtime"],
      },
    );
    const { body } = await ask("halt");
    expect(body).toMatchObject({ kind: "refused", refusal: "no_key" });
    expect(daemon.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });
});

/**
 * Sealed commands (spec/signed-request-envelope-v1.md §11), end to end:
 * the requester's real seal, the relay's real routing, the CLI responder's
 * real handler.
 */
describe("sealed commands — what crosses the relay", () => {
  const SENTINEL = "Medical: SENTINEL-c1d2";

  it("no Medical sentinel in any request or response, for every runtime verb, on the CLI responder", async () => {
    const { AGENT_COMMAND_RUNTIME_VERBS } = await import("@motebit/crypto");
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime", "run_ledger"],
      goals: [SENTINEL],
      configure: (rt) =>
        rt.setRunLedgerReader({
          listRecent: () => [],
          get: () => ({ kind: "missing" as const }),
        }),
    });
    for (const verb of AGENT_COMMAND_RUNTIME_VERBS) {
      const { status, wire } = await ask(verb, SENTINEL);
      expect(status, `${verb}: ${wire}`).toBe(200);
      expect(wire).not.toContain("SENTINEL");
    }
    // The request frames the relay delivered, and every reply the runtime
    // sent back up the wire.
    expect(daemon.received).toHaveLength(AGENT_COMMAND_RUNTIME_VERBS.length);
    for (const f of daemon.received) expect(f).not.toContain("SENTINEL");
    for (const r of daemon.replied) {
      expect(Object.keys(r as object)).toEqual(["sealed"]);
      expect(JSON.stringify(r)).not.toContain("SENTINEL");
    }
  });

  it("an OLD responder rejects a sealed goal-scoped halt on audience — no halt occurs", async () => {
    // A relay that misroutes (or predates capability routing) hands the
    // sealed frame to a pre-sealing build. Its verifier matches the plain
    // audience exactly, so it refuses — it never runs `halt` with the
    // ciphertext as the goal id or the reason.
    const old = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-old",
      capabilities: ["background", "unattended_runtime"],
      goals: ["goal-1"],
      preSealingBuild: true,
    });
    await old.deliver(await sealedFrame("halt", "goal goal-1"));
    expect(JSON.stringify(old.replied)).toMatch(/verification failed/);
    expect(old.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });

  it("the relay does not route a sealed request to an old responder: 404 'device needs update', nothing delivered", async () => {
    const old = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-old",
      capabilities: ["background", "unattended_runtime"],
      preSealingBuild: true,
    });
    const { status, wire } = await ask("halt");
    expect(status).toBe(404);
    expect(wire).toMatch(/device needs update/);
    expect(old.received).toEqual([]);
  });

  it("an OLD requester's plaintext halt is refused by a new responder with the fixed reply — and nothing stops", async () => {
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      args: SENTINEL,
      motebitId,
      identityPrivateKey: keys.privateKey,
    });
    const res = await relay.app.request(`/api/v1/agents/${motebitId}/command`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ command: "halt", args: SENTINEL, envelope }),
    });
    expect(await res.json()).toEqual({
      refused: "requires_sealed",
      summary: "this device requires sealed commands; update the requesting client",
    });
    expect(daemon.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });

  it("a frame carrying both args and sealed_args is refused by the responder, and nothing stops", async () => {
    const daemon = attachRuntime(H(), {
      label: "run",
      deviceId: "dev-1",
      capabilities: ["background", "unattended_runtime"],
    });
    const frame = JSON.parse(await sealedFrame("halt")) as Record<string, unknown>;
    await daemon.deliver(JSON.stringify({ ...frame, args: "plaintext" }));
    expect(daemon.replied).toEqual([
      { refused: "envelope_invalid", summary: "command_request rejected: envelope invalid" },
    ]);
    expect(daemon.runtime.halts?.listActive(motebitId) ?? []).toHaveLength(0);
  });
});
