/**
 * The phone as a RESPONDER to relay-forwarded commands
 * (spec/signed-request-envelope-v1.md §11), through the real controller and
 * the real `answerAgentCommandFrame`: it announces `sealed_commands`,
 * answers a sealed frame with `{sealed}` that opens only for the request
 * (no Medical text on the wire), and refuses an old requester's plaintext
 * runtime verb with the fixed reply.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { InMemoryEventStore } from "@motebit/event-log";
import { InMemoryConversationSyncStore } from "@motebit/sync-engine";
import {
  bytesToHex,
  generateKeypair,
  prepareAgentCommandRequest,
  signAgentCommandEnvelope,
  type KeyPair,
} from "@motebit/encryption";

vi.mock("@motebit/runtime", async () => ({
  ...(await vi.importActual<typeof import("@motebit/runtime")>("@motebit/runtime")),
  // The onboarding self-test talks to a live relay; not under test here.
  cmdSelfTest: vi.fn(async () => ({ summary: "ok", data: { status: "passed" } })),
  getOrPinRelayKey: vi.fn(async () => "relay-public-key"),
}));

const asyncStoreData = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(asyncStoreData.get(key) ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      asyncStoreData.set(key, value);
      return Promise.resolve();
    }),
    removeItem: vi.fn((key: string) => {
      asyncStoreData.delete(key);
      return Promise.resolve();
    }),
  },
}));

import { MobileSyncController } from "../sync-controller";
import type { SyncControllerDeps } from "../sync-controller";

const MID = "mote-sealed-phone";
const realSetTimeout = globalThis.setTimeout;

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data: string): void {
    this.sent.push(data);
    const msg = JSON.parse(data) as { type: string };
    if (msg.type === "auth") {
      setTimeout(
        () => this.onmessage?.({ data: JSON.stringify({ type: "auth_result", ok: true }) }),
        0,
      );
    }
  }
  close(): void {
    this.readyState = 3;
  }
  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

let keys: KeyPair;
let runtime: unknown = null;

function makeDeps(): SyncControllerDeps {
  const eventStore = new InMemoryEventStore();
  return {
    getRuntime: () => runtime as never,
    getMotebitId: () => MID,
    getDeviceId: () => "dev-sealed",
    getPublicKey: () => bytesToHex(keys.publicKey),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a partial storage bundle: the cycle reads these
    getStorage: () =>
      ({ eventStore, conversationSyncStore: new InMemoryConversationSyncStore() }) as any,
    getLocalEventStore: () => eventStore,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only `get` is read on this path
    getKeyring: () =>
      ({
        get: (k: string) =>
          Promise.resolve(k === "device_private_key" ? bytesToHex(keys.privateKey) : null),
      }) as any,
    getPrivKeyBytes: () => Promise.resolve(new Uint8Array(keys.privateKey)),
    createSyncToken: async () => "tok",
    registerPushToken: vi.fn(() => Promise.resolve()),
    removePushToken: vi.fn(() => Promise.resolve()),
    startPushLifecycle: vi.fn(),
    stopPushLifecycle: vi.fn(),
  };
}

beforeEach(async () => {
  keys = await generateKeypair();
  runtime = null;
  vi.useFakeTimers();
  FakeSocket.all = [];
  asyncStoreData.clear();
  asyncStoreData.set("motebit:self-test-done", "true");
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/clock")) return Response.json({ latest_clock: 0 });
      if (path.endsWith("/conversations")) return Response.json({ conversations: [] });
      if (path.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({ events: [], next_seq: 0, has_more: false, latest_seq: 0 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A runtime with only what the sync cycle reads; the command path executes on it. */
function fakeRuntime(): unknown {
  return {
    bindRelay: vi.fn(),
    unbindRelay: vi.fn(),
    setDelegationAdapter: vi.fn(),
    recoverDelegatedSteps: async function* () {},
    getToolRegistry: () => ({ list: () => [] }),
    getPrecision: () => ({ explorationDrive: 0.5 }),
  };
}

async function connected(): Promise<{ ctrl: MobileSyncController; sock: FakeSocket }> {
  // The frame handler is attached only when a runtime exists at connect.
  runtime = fakeRuntime();
  const ctrl = new MobileSyncController(makeDeps());
  await ctrl.startSync("https://relay.sealed.test");
  await vi.advanceTimersByTimeAsync(3_100); // the first cycle runs 3 s after start
  await vi.advanceTimersByTimeAsync(100);
  const sock = FakeSocket.all.filter((s) => s.readyState === 1).at(-1);
  if (!sock) throw new Error("no socket");
  return { ctrl, sock };
}

async function answerFor(sock: FakeSocket, id: string): Promise<unknown> {
  for (let i = 0; i < 300; i++) {
    for (const raw of sock.sent) {
      const m = JSON.parse(raw) as { type: string; id?: string; result?: unknown };
      if (m.type === "command_response" && m.id === id) return m.result;
    }
    await vi.advanceTimersByTimeAsync(5);
    await new Promise((r) => realSetTimeout(r, 1));
  }
  throw new Error(`no answer for ${id}`);
}

describe("mobile answers sealed commands", () => {
  it("announces sealed_commands; a sealed answer carries no Medical text and opens for the request", async () => {
    const { ctrl, sock } = await connected();
    expect(decodeURIComponent(sock.url)).toContain("sealed_commands");
    const req = await prepareAgentCommandRequest({
      command: "forget",
      args: "Medical: SENTINEL",
      motebitId: MID,
      identityPrivateKey: keys.privateKey,
    });
    sock.deliver({ type: "command_request", id: "sealed-m", ...req.body });
    const result = await answerFor(sock, "sealed-m");
    expect(Object.keys(result as object)).toEqual(["sealed"]);
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    expect((await req.readReply(result)).kind).toBe("result");
    ctrl.stopSync();
  });

  it("an old requester's plaintext halt is refused with the fixed reply", async () => {
    const { ctrl, sock } = await connected();
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      args: "Medical: SENTINEL",
      motebitId: MID,
      identityPrivateKey: keys.privateKey,
    });
    sock.deliver({
      type: "command_request",
      id: "plain-m",
      command: "halt",
      args: "Medical: SENTINEL",
      envelope,
    });
    expect(await answerFor(sock, "plain-m")).toEqual({
      refused: "requires_sealed",
      summary: "this device requires sealed commands; update the requesting client",
    });
    ctrl.stopSync();
  });

  it("the same sealed frame delivered twice: the second is refused as a replay", async () => {
    const { ctrl, sock } = await connected();
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: MID,
      identityPrivateKey: keys.privateKey,
    });
    sock.deliver({ type: "command_request", id: "replay-m1", ...req.body });
    expect(Object.keys((await answerFor(sock, "replay-m1")) as object)).toEqual(["sealed"]);
    sock.deliver({ type: "command_request", id: "replay-m2", ...req.body });
    expect(await answerFor(sock, "replay-m2")).toEqual({
      refused: "replay",
      summary: "command_request rejected: replay",
    });
    ctrl.stopSync();
  });
});
