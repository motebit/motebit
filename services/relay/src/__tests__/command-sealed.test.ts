/**
 * Sealed agent commands at the relay (spec/signed-request-envelope-v1.md §11).
 *
 * The relay accepts `sealed_args`, verifies the digest over
 * `{command, sealed_args}`, forwards `sealed_args` in the frame (never
 * `args` beside it), routes only to a peer announcing `sealed_commands`,
 * and passes the runtime's `result: {sealed}` through unchanged — so the
 * HTTP body is `{"sealed": …}`. It reads neither: no Medical sentinel
 * appears in any frame it sends or any body it answers.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { SyncRelay } from "../index.js";
import { generateKeypair, bytesToHex, signAgentCommandEnvelope } from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";
import {
  AGENT_COMMAND_REFUSALS,
  agentCommandRefusal,
  deriveCommandFrameKey,
  openAgentCommandArgs,
  prepareAgentCommandRequest,
  sealAgentCommandResult,
} from "@motebit/encryption";
import { JSON_AUTH, createTestRelay } from "./test-helpers.js";
import { handleCommandResponse } from "../command-route.js";

const AGENT_ID = "36080ffe-seal-8000-a000-0000000000aa";
const SENTINEL = "Medical: SENTINEL-7f3a";

let relay: SyncRelay;
let keys: KeyPair;

beforeEach(async () => {
  relay = await createTestRelay();
  keys = await generateKeypair();
  await relay.app.request(`/api/v1/agents/register`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify({
      motebit_id: AGENT_ID,
      endpoint_url: "http://localhost:9999/mcp",
      capabilities: ["web_search"],
      public_key: bytesToHex(keys.publicKey),
    }),
  });
});

afterEach(() => {
  void relay.close();
});

/**
 * A connected runtime that answers the way a sealed responder does: opens
 * `sealed_args`, and answers `{sealed}` bound to the request. Records
 * every frame the relay sent it.
 */
function sealedPeer(deviceId: string, capabilities: string[]) {
  const frames: string[] = [];
  const peer = {
    ws: {
      readyState: 1,
      send: (payload: string) => {
        const frame = JSON.parse(payload) as {
          type: string;
          id: string;
          command: string;
          sealed_args?: string;
          envelope: { nonce: string; signature: string };
        };
        // Only command frames are the subject; the relay sends others too.
        if (frame.type !== "command_request") return;
        frames.push(payload);
        void (async () => {
          const binding = {
            key: deriveCommandFrameKey(keys.privateKey),
            motebitId: AGENT_ID,
            command: frame.command,
            nonce: frame.envelope.nonce,
          };
          // A frame that does not open is refused, as a responder does.
          let result: unknown;
          try {
            const args = await openAgentCommandArgs({
              ...binding,
              sealedArgs: frame.sealed_args ?? "",
            });
            result = await sealAgentCommandResult({
              ...binding,
              requestSignature: frame.envelope.signature,
              result: { summary: `answered ${frame.command}: ${SENTINEL} ${args ?? ""}` },
            });
          } catch {
            result = agentCommandRefusal("envelope_invalid");
          }
          handleCommandResponse(frame.id, result, {
            motebitId: AGENT_ID,
            declaredDeviceId: deviceId,
            authenticatedDid: null,
          });
        })();
      },
    },
    deviceId,
    deviceIdDeclared: true,
    capabilities,
  };
  return { peer, frames };
}

function connect(...peers: Array<{ peer: unknown }>): void {
  relay.connections.set(
    AGENT_ID,
    peers.map((p) => p.peer) as unknown as Parameters<typeof relay.connections.set>[1],
  );
}

async function post(body: Record<string, unknown>) {
  const res = await relay.app.request(`/api/v1/agents/${AGENT_ID}/command`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

const ALL_PEER_CAPS = ["background", "unattended_runtime", "run_ledger", "sealed_commands"];

describe("the relay accepts, verifies and forwards sealed_args", () => {
  it("result.sealed reaches the requester intact, and no Medical sentinel crosses the relay for any runtime verb", async () => {
    const { AGENT_COMMAND_RUNTIME_VERBS } = await import("@motebit/crypto");
    const daemon = sealedPeer("daemon", ALL_PEER_CAPS);
    connect(daemon);
    for (const verb of AGENT_COMMAND_RUNTIME_VERBS) {
      const req = await prepareAgentCommandRequest({
        command: verb,
        args: SENTINEL,
        motebitId: AGENT_ID,
        identityPrivateKey: keys.privateKey,
      });
      const bodyText = JSON.stringify(req.body);
      expect(bodyText).not.toContain("SENTINEL");
      const { status, text } = await post(req.body);
      expect(status, `${verb}: ${text}`).toBe(200);
      // What left the relay as an HTTP body: `{sealed}` only.
      expect(Object.keys(JSON.parse(text) as object)).toEqual(["sealed"]);
      expect(text).not.toContain("SENTINEL");
      const reply = await req.readReply(JSON.parse(text));
      expect(reply).toEqual({
        kind: "result",
        result: { summary: `answered ${verb}: ${SENTINEL} ${SENTINEL}` },
      });
    }
    // Every frame the relay sent: sealed_args, never args, no sentinel.
    expect(daemon.frames).toHaveLength(AGENT_COMMAND_RUNTIME_VERBS.length);
    for (const f of daemon.frames) {
      const frame = JSON.parse(f) as Record<string, unknown>;
      expect(typeof frame.sealed_args).toBe("string");
      expect("args" in frame).toBe(false);
      expect(f).not.toContain("SENTINEL");
    }
  });

  it("a frame carrying both args and sealed_args is rejected 400 and nothing is delivered", async () => {
    const daemon = sealedPeer("daemon", ALL_PEER_CAPS);
    connect(daemon);
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status } = await post({ ...req.body, args: "plaintext" });
    expect(status).toBe(400);
    expect(daemon.frames).toEqual([]);
  });

  it("`args: null` beside sealed_args is absent — accepted, as the responder reads it", async () => {
    const daemon = sealedPeer("daemon", ALL_PEER_CAPS);
    connect(daemon);
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status, text } = await post({ ...req.body, args: null });
    expect(status, text).toBe(200);
    expect(daemon.frames).toHaveLength(1);
    expect((await req.readReply(JSON.parse(text))).kind).toBe("result");
  });

  it("any other non-null args beside sealed_args is rejected 400", async () => {
    const daemon = sealedPeer("daemon", ALL_PEER_CAPS);
    connect(daemon);
    for (const args of [5, "", false, { x: 1 }]) {
      const req = await prepareAgentCommandRequest({
        command: "halt",
        motebitId: AGENT_ID,
        identityPrivateKey: keys.privateKey,
      });
      const { status } = await post({ ...req.body, args });
      expect(status, JSON.stringify(args)).toBe(400);
    }
    expect(daemon.frames).toEqual([]);
  });

  it("sealed_args swapped in transit is refused 401 (the digest is over {command, sealed_args})", async () => {
    const daemon = sealedPeer("daemon", ALL_PEER_CAPS);
    connect(daemon);
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status } = await post({ ...req.body, sealed_args: `${String(req.body.sealed_args)}A` });
    expect(status).toBe(401);
    expect(daemon.frames).toEqual([]);
  });

  it("a sealed envelope presented with args instead of sealed_args is refused 401", async () => {
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status } = await post({
      command: "halt",
      args: req.body.sealed_args,
      envelope: req.body.envelope,
    });
    expect(status).toBe(401);
  });
});

describe("sealed_commands capability routing", () => {
  it("no connected runtime announces sealed_commands ⇒ 404 'device needs update', nothing delivered", async () => {
    const old = sealedPeer("old-daemon", ["background", "unattended_runtime"]);
    connect(old);
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status, text } = await post(req.body);
    expect(status).toBe(404);
    expect(text).toContain(AGENT_COMMAND_REFUSALS.device_needs_update);
    expect(old.frames).toEqual([]);
  });

  it("a sealed request skips an old peer for a sealed-capable one", async () => {
    const old = sealedPeer("old-daemon", ["background"]);
    const fresh = sealedPeer("new-desktop", ["background", "sealed_commands"]);
    connect(old, fresh);
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    const { status } = await post(req.body);
    expect(status).toBe(200);
    expect(old.frames).toEqual([]);
    expect(fresh.frames).toHaveLength(1);
  });

  it("the plaintext shape still routes as before (an old requester reaches an old responder)", async () => {
    const frames: string[] = [];
    connect({
      peer: {
        ws: { readyState: 1, send: (p: string) => frames.push(p) },
        deviceId: "old",
        deviceIdDeclared: true,
        capabilities: ["background"],
      },
    });
    const envelope = await signAgentCommandEnvelope({
      command: "state",
      motebitId: AGENT_ID,
      identityPrivateKey: keys.privateKey,
    });
    void post({ command: "state", envelope });
    await new Promise((r) => setTimeout(r, 50));
    expect(frames).toHaveLength(1);
    expect("sealed_args" in (JSON.parse(frames[0]!) as object)).toBe(false);
  });
});
