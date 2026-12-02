/**
 * #816 (spatial sibling) — the 4.5-minute token refresh must attach the
 * command handler to the replacement adapter and answer on it.
 *
 * Spatial already retired the right adapter, but attached `command_request`
 * only to the FIRST adapter and answered through that adapter's closed
 * `sendRaw`, so after the first refresh the one open socket was deaf.
 *
 * Real `@motebit/sync-engine` adapters over a fake WebSocket that models the
 * relay side: which sockets are open, which authenticated, what each one
 * received and sent. Only time is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { EventLogEntry } from "@motebit/sdk";
import {
  EncryptedEventStoreAdapter,
  SyncEngine,
  WebSocketEventStoreAdapter,
} from "@motebit/sync-engine";
import { InMemoryEventStore } from "@motebit/event-log";

vi.mock("@motebit/runtime", async () => {
  const actual = await vi.importActual<object>("@motebit/runtime");
  return {
    ...actual,
    // The onboarding self-test talks to a live relay; not under test here.
    cmdSelfTest: vi.fn(async () => ({ summary: "ok", data: { status: "passed" } })),
  };
});

vi.mock("@motebit/browser-persistence", () => ({
  IdbConversationStore: class {},
  IdbConversationSyncStore: class {},
  IdbPlanStore: class {},
  IdbPlanSyncStore: class {},
}));

import { SpatialSyncController } from "../sync-controller";
import type { SpatialSyncControllerDeps } from "../sync-controller";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "@motebit/runtime";

// ---------------------------------------------------------------------------
// Fake relay
// ---------------------------------------------------------------------------

interface RelayState {
  sockets: FakeSocket[];
  down: boolean;
  pushed: string[];
  responses: Array<{ socket: number; id: string; result?: unknown }>;
  /** How long the relay takes to answer `auth`. */
  authDelayMs: number;
}

let relay: RelayState;

class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  authed = false;
  readonly index: number;

  constructor(public url: string) {
    this.index = relay.sockets.length;
    relay.sockets.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      if (relay.down) {
        this.readyState = 3;
        this.onclose?.();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open");
    const msg = JSON.parse(data) as {
      type: string;
      id?: string;
      result?: unknown;
      events?: Array<{ event_id: string }>;
    };
    if (msg.type === "auth") {
      setTimeout(() => {
        if (this.readyState !== 1) return;
        this.authed = true;
        this.onmessage?.({ data: JSON.stringify({ type: "auth_result", ok: true }) });
      }, relay.authDelayMs);
    } else if (msg.type === "push") {
      for (const e of msg.events ?? []) relay.pushed.push(e.event_id);
      // The relay acknowledges every push frame it processed; the socket
      // adapter resolves an append only on that ack (#914).
      void Promise.resolve().then(() => {
        if (this.readyState !== 1) return;
        this.onmessage?.({
          data: JSON.stringify({ type: "ack", accepted: msg.events?.length ?? 0 }),
        });
      });
    } else if (msg.type === "command_response") {
      relay.responses.push({ socket: this.index, id: msg.id ?? "", result: msg.result });
    }
  }

  /** Client-initiated close (the adapter nulls `onclose` first). */
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  /** The relay drops the connection. */
  drop(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

/** Sockets the relay holds open — what `sockets_open` counts. */
function openSockets(): FakeSocket[] {
  return relay.sockets.filter((s) => s.readyState !== 3);
}

function sendCommand(to: FakeSocket, id: string): void {
  to.deliver({ type: "command_request", id, command: "state" });
}

function entry(id: string, clock: number): EventLogEntry {
  return {
    event_id: id,
    motebit_id: "m-123",
    timestamp: 0,
    event_type: "state_updated",
    payload: { n: clock },
    version_clock: clock,
    tombstoned: false,
  } as unknown as EventLogEntry;
}

const REFRESH_MS = 4.5 * 60_000;
const realSetTimeout = globalThis.setTimeout;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeRuntime(): any {
  // The relay binding and the plan-step adapter are a REAL runtime's (design
  // runtime-relay-binding 4b §2): `setDelegationAdapter` watches what it
  // installs on its plan engine.
  const real = new MotebitRuntime(
    { motebitId: "m-123", tickRateHz: 0 },
    { storage: createInMemoryStorage(), renderer: new NullRenderer() },
  );
  const engine = (real as unknown as { planEngine: { setDelegationAdapter(a: unknown): void } })
    .planEngine;
  return {
    getToolRegistry: () => ({ list: () => [] }),
    setDelegationAdapter: vi.spyOn(engine, "setDelegationAdapter"),
    bindRelay: (b: Parameters<MotebitRuntime["bindRelay"]>[0]) => real.bindRelay(b),
    unbindRelay: () => real.unbindRelay(),
    getDelegationRelay: () => real.getDelegationRelay(),
    connectSync: vi.fn(),
    startSync: vi.fn(),
    sync: { onStatusChange: vi.fn(() => () => {}), stop: vi.fn() },
    getPrecision: () => ({ explorationDrive: 0.5 }),
    recoverDelegatedSteps: async function* () {},
  };
}

let token: () => Promise<string>;

let identity: { publicKey: string; privateKey: Uint8Array } = {
  publicKey: "a".repeat(64),
  privateKey: new Uint8Array(32).fill(7),
};

function makeDeps(runtime: unknown): SpatialSyncControllerDeps {
  let pk: Uint8Array | null = identity.privateKey;
  return {
    getRuntime: () => runtime as never,
    getMotebitId: () => "m-123",
    getDeviceId: () => "d-456",
    getPublicKey: () => identity.publicKey,
    getNetworkSettings: () => ({ relayUrl: "https://relay.test", showNetwork: true }),
    getStorage: () => null,
    getPlanStore: () => null,
    getPrivKey: () => pk,
    clearPrivKey: () => {
      pk = null;
    },
    getTokenFactory: () => () => token(),
  };
}

/** The remote the sync engine currently pushes to. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function currentRemote(runtime: any): { append(e: EventLogEntry): Promise<void> } {
  const calls = runtime.connectSync.mock.calls as Array<
    [{ append(e: EventLogEntry): Promise<void> }]
  >;
  return calls[calls.length - 1]![0];
}

async function started() {
  const runtime = makeRuntime();
  const ctrl = new SpatialSyncController(makeDeps(runtime));
  await ctrl.connectRelay();
  await vi.advanceTimersByTimeAsync(10);
  return { ctrl, runtime };
}

beforeEach(() => {
  vi.useFakeTimers();
  relay = { sockets: [], down: false, pushed: [], responses: [], authDelayMs: 0 };
  identity = { publicKey: "a".repeat(64), privateKey: new Uint8Array(32).fill(7) };
  token = async () => "signed-token";
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "" })),
  );
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("spatial sync token refresh (#816)", () => {
  it("across five refreshes exactly one socket is open, it is the newest, and it answers a command once", async () => {
    const { ctrl } = await started();
    expect(openSockets()).toHaveLength(1);

    for (let n = 1; n <= 5; n++) {
      await vi.advanceTimersByTimeAsync(REFRESH_MS);
      await vi.advanceTimersByTimeAsync(10);

      const open = openSockets();
      expect(open, `after refresh ${n}`).toHaveLength(1);
      expect(open[0]).toBe(relay.sockets[relay.sockets.length - 1]);
      expect(open[0]!.authed).toBe(true);

      const id = `cmd-${n}`;
      sendCommand(open[0]!, id);
      await vi.advanceTimersByTimeAsync(10);
      const answers = relay.responses.filter((r) => r.id === id);
      expect(answers, `command after refresh ${n}`).toHaveLength(1);
      expect(answers[0]!.socket).toBe(open[0]!.index);
    }
    await ctrl.disconnectRelay();
    expect(openSockets()).toHaveLength(0);
  });

  it("an event queued while offline across a refresh reaches the relay on the replacement", async () => {
    const { ctrl, runtime } = await started();
    // One refresh first, so the adapter being replaced is not the first one.
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    await vi.advanceTimersByTimeAsync(10);

    // #914: the append resolves on the ack; its frame waits a short linger
    // (fake time) after the encryption (real time).
    const before = currentRemote(runtime).append(entry("e-before", 1));
    let sent = false;
    void before.finally(() => (sent = true));
    for (let i = 0; i < 200 && !sent; i++) {
      await vi.advanceTimersByTimeAsync(5);
      await new Promise((r) => realSetTimeout(r, 1));
    }
    await before;
    await vi.advanceTimersByTimeAsync(10);
    expect(relay.pushed).toContain("e-before");

    // Outage: the relay drops the socket; an event is queued offline.
    relay.down = true;
    for (const s of openSockets()) s.drop();
    // Queued offline: it resolves only on an ack, and the refresh hands it
    // to the replacement (#914) — so it is not awaited here. Its encryption
    // runs in REAL time while the refresh runs on fake time: wait for it to
    // reach the (soon retired) socket adapter before the clock moves, so this
    // test is the "queued before the refresh" cell, every run (#989 CI).
    // The other orderings are enumerated below.
    const gate = gateEncryption();
    void currentRemote(runtime)
      .append(entry("e-offline", 2))
      .catch(() => {});
    gate.release();
    await untilReal(() => gate.reached("e-offline"), "e-offline to reach a socket adapter");
    gate.restore();

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    relay.down = false;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(relay.pushed.filter((e) => e === "e-offline")).toHaveLength(1);
    expect(openSockets()).toHaveLength(1);
    await ctrl.disconnectRelay();
  });

  it("an append already encrypting when the refresh swaps the socket reaches the relay", async () => {
    const { ctrl, runtime } = await started();
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    await vi.advanceTimersByTimeAsync(10);

    let release: (t: string) => void = () => {};
    token = () => new Promise<string>((r) => (release = r));
    await vi.advanceTimersByTimeAsync(REFRESH_MS); // the second refresh waits on its token
    const appending = currentRemote(runtime).append(entry("e-straddle", 1)); // encrypting
    token = async () => "signed-token";
    release("fresh-token");
    // The refresh finishes in microtasks, before the encryption does.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // #914: the append resolves on the relay's ack, which needs the fresh
    // socket to connect (fake time) after the encryption finishes (real time).
    let acked = false;
    void appending.finally(() => (acked = true));
    for (let i = 0; i < 200 && !acked; i++) {
      await vi.advanceTimersByTimeAsync(5);
      await new Promise((r) => realSetTimeout(r, 1));
    }
    await appending;
    await vi.advanceTimersByTimeAsync(10);

    expect(relay.pushed.filter((e) => e === "e-straddle")).toHaveLength(1);
    expect(openSockets()).toHaveLength(1);
    await ctrl.disconnectRelay();
  });

  it("a plan-step delegation started after refresh 1 resolves after refresh 2, submitted once", async () => {
    let submissions = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
        if (
          /\/agent\/[^/]+\/task$/.test(String(url)) &&
          init?.method === "POST" &&
          String(init.body).includes("plan_engine")
        ) {
          submissions++;
          return {
            ok: true,
            status: 201,
            headers: new Headers(),
            json: async () => ({ task_id: `plan-${submissions}` }),
            text: async () => "",
          };
        }
        return {
          ok: false,
          status: 503,
          headers: new Headers(),
          json: async () => ({}),
          text: async () => "",
        };
      }),
    );
    const { ctrl, runtime } = await started();
    const wait = () => vi.advanceTimersByTimeAsync(10);
    const setDel = runtime.setDelegationAdapter.mock.calls as unknown[][];
    await vi.advanceTimersByTimeAsync(REFRESH_MS); // refresh 1
    await wait();

    // The adapter the runtime's plan engine delegates through now.
    const adapter = setDel[setDel.length - 1]![0] as unknown as {
      delegateStep: (step: unknown, timeoutMs: number) => Promise<unknown>;
    };
    let outcome = "pending";
    void adapter
      .delegateStep(
        { step_id: "s1", description: "d", prompt: "p", required_capabilities: [] },
        300_000,
      )
      .then(
        () => (outcome = "resolved"),
        (e: Error) => (outcome = `rejected: ${e.message}`),
      );
    await wait();
    expect(submissions).toBe(1);

    await vi.advanceTimersByTimeAsync(REFRESH_MS); // refresh 2 retires the submitting socket
    await wait();
    const open = openSockets();
    expect(open).toHaveLength(1);
    // The relay delivers the result on the socket that is open now.
    open[0]!.deliver({
      type: "task_result",
      task_id: "plan-1",
      // A relay receipt names the task it answers (#890 r5: the adapter
      // settles only on a receipt bound to its current task).
      receipt: {
        task_id: "plan-1",
        relay_task_id: "plan-1",
        status: "completed",
        result: "ok",
        motebit_id: "w",
      },
    });
    await wait();
    expect(outcome).toBe("resolved");

    await vi.advanceTimersByTimeAsync(310_000); // past the delegation timeout
    await wait();
    expect(submissions).toBe(1);
    await ctrl.disconnectRelay();
  });

  it("a refresh whose token was minting when the relay disconnected opens nothing", async () => {
    const { ctrl } = await started();
    let release: (t: string) => void = () => {};
    token = () => new Promise<string>((r) => (release = r));

    await vi.advanceTimersByTimeAsync(REFRESH_MS); // refresh waits on the token
    token = async () => "signed-token"; // the deregister call mints normally
    await ctrl.disconnectRelay();
    release("late-token");
    // Let any real async work in the refresh (key derivation) finish.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => realSetTimeout(r, 5));
      await vi.advanceTimersByTimeAsync(10);
    }

    expect(openSockets()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// #914 (PR #989 CI): where an append queued offline meets the refresh
// ---------------------------------------------------------------------------
//
// The sync engine's remote is the ENCRYPTED wrapper over the live socket:
// an append encrypts (real time — WebCrypto) and only then reaches the
// socket adapter that is current AT THAT MOMENT, while the refresh runs on
// fake time. So whether an offline event lands in the retired adapter's
// queue (and is handed over) or in the replacement's depends on when the
// encryption finishes — and a test that asserts before it has finished sees
// nothing (the #989 CI failure). These cells take that ordering out of the
// scheduler's hands: the encryption is GATED and released at a chosen
// refresh phase — before the token mint, during it, or after the swap
// (disconnect, hand-off and swap run synchronously after the mint, so no
// continuation can land between them) — crossed with whether the queue
// deadline fired first. In every cell the event reaches the relay exactly
// once.

type Phase = "before-mint" | "during-mint" | "after-swap";

/** Hold every encryption until `release()`; report when an event reached a socket adapter. */
function gateEncryption(): {
  release(): void;
  reached(id: string): boolean;
  /** How many refreshes have handed an adapter's queue on (`takePendingEvents`). */
  swaps(): number;
  restore(): void;
} {
  const proto = EncryptedEventStoreAdapter.prototype as unknown as {
    encryptPayload(p: unknown): Promise<unknown>;
  };
  const real = proto.encryptPayload;
  const held: Array<() => void> = [];
  const encrypt = vi.spyOn(proto, "encryptPayload").mockImplementation(async function (
    this: unknown,
    p: unknown,
  ) {
    await new Promise<void>((r) => held.push(r));
    return real.call(this, p);
  });
  const handed = vi.spyOn(WebSocketEventStoreAdapter.prototype, "append");
  const handOffs = vi.spyOn(WebSocketEventStoreAdapter.prototype, "takePendingEvents");
  return {
    release: () => {
      for (const r of held.splice(0)) r();
    },
    reached: (id) => handed.mock.calls.some((c) => c[0].event_id === id),
    swaps: () => handOffs.mock.calls.length,
    restore: () => {
      encrypt.mockRestore();
      handed.mockRestore();
      handOffs.mockRestore();
    },
  };
}

/**
 * Let real-time work (the encryption, a real token mint) finish, moving fake
 * time only by `stepMs` per turn (0: not at all).
 */
async function untilReal(pred: () => boolean, what: string, stepMs = 0): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (pred()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise((r) => realSetTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** One surface's sync session, with the refresh's token mint under the test's control. */
interface RefreshHarness {
  /** When the refresh timer was armed. */
  t0: number;
  remote(): { append(e: EventLogEntry): Promise<void> };
  /** While held, a refresh's token mint waits for `releaseMint()`. */
  holdMint(): void;
  releaseMint(): void;
  stop(): Promise<void>;
  motebitId: string;
}

async function makeHarness(): Promise<RefreshHarness> {
  const runtime = makeRuntime();
  const ctrl = new SpatialSyncController(makeDeps(runtime));
  let hold = false;
  let release: (t: string) => void = () => {};
  token = () =>
    hold ? new Promise<string>((r) => (release = r)) : Promise.resolve("signed-token");
  const t0 = Date.now();
  await ctrl.connectRelay();
  await vi.advanceTimersByTimeAsync(10);
  return {
    t0,
    remote: () => currentRemote(runtime),
    holdMint: () => {
      hold = true;
    },
    releaseMint: () => {
      hold = false;
      release("fresh-token");
    },
    stop: async () => {
      hold = false;
      await ctrl.disconnectRelay();
    },
    motebitId: "m-123",
  };
}

describe("#914: an event queued offline meets a refresh at every phase", () => {
  const QUEUE_DEADLINE_MS = 15_000; // the socket adapter's default pushAckTimeoutMs

  async function cell(phase: Phase, deadlineFirst: boolean): Promise<void> {
    const h = await makeHarness();
    const gate = gateEncryption();
    // One refresh first, so the adapter being replaced is not the first one.
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    await untilReal(() => gate.swaps() >= 1, "the first refresh's swap");
    const swapsBefore = gate.swaps();
    const refreshAt = h.t0 + 2 * REFRESH_MS;

    relay.down = true;
    for (const s of openSockets()) s.drop();
    try {
      void h
        .remote()
        .append(entry("e-offline", 2))
        .catch(() => {});
      const land = async (): Promise<void> => {
        gate.release();
        await untilReal(() => gate.reached("e-offline"), "e-offline to reach a socket adapter");
      };
      const swapped = async (): Promise<void> => {
        await untilReal(() => gate.swaps() > swapsBefore, "the refresh's swap");
      };

      if (phase === "before-mint") {
        if (!deadlineFirst) await vi.advanceTimersByTimeAsync(refreshAt - 5_000 - Date.now());
        await land(); // queued on the adapter the refresh will retire
        await vi.advanceTimersByTimeAsync(refreshAt + 10 - Date.now());
        await swapped();
      } else if (phase === "during-mint") {
        h.holdMint();
        await vi.advanceTimersByTimeAsync(refreshAt + 10 - Date.now()); // the mint is pending
        expect(gate.swaps()).toBe(swapsBefore);
        await land(); // still the to-be-retired adapter's queue
        if (deadlineFirst) await vi.advanceTimersByTimeAsync(QUEUE_DEADLINE_MS + 5_000);
        h.releaseMint();
        await swapped();
      } else {
        await vi.advanceTimersByTimeAsync(refreshAt + 10 - Date.now());
        await swapped();
        await land(); // the replacement's queue
        if (deadlineFirst) await vi.advanceTimersByTimeAsync(QUEUE_DEADLINE_MS + 5_000);
      }

      relay.down = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relay.pushed.filter((e) => e === "e-offline")).toHaveLength(1);
      expect(openSockets()).toHaveLength(1);
    } finally {
      gate.restore();
      await h.stop();
    }
  }

  for (const phase of ["before-mint", "during-mint", "after-swap"] as const) {
    for (const deadlineFirst of [true, false]) {
      it(`encryption done ${phase}, queue deadline ${deadlineFirst ? "fired" : "not fired"} first: reaches the relay once`, async () => {
        await cell(phase, deadlineFirst);
      });
    }
  }

  it("the CI failure (#989): encryption still running when the test's clock stops — the event is late, not lost", async () => {
    const h = await makeHarness();
    relay.down = true;
    for (const s of openSockets()) s.drop();
    const gate = gateEncryption();
    try {
      void h
        .remote()
        .append(entry("e-late", 2))
        .catch(() => {});
      await vi.advanceTimersByTimeAsync(REFRESH_MS);
      await untilReal(() => gate.swaps() > 0, "the refresh's swap");
      relay.down = false;
      await vi.advanceTimersByTimeAsync(60_000);
      // What CI saw: the fake clock ran out before the (real-time)
      // encryption finished, so the event had reached no adapter yet.
      expect(relay.pushed).not.toContain("e-late");
      // It was never dropped: once encrypted, it goes out on the live socket.
      gate.release();
      await untilReal(() => gate.reached("e-late"), "e-late to reach a socket adapter");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relay.pushed.filter((e) => e === "e-late")).toHaveLength(1);
    } finally {
      gate.restore();
      await h.stop();
    }
  });

  it("product level: the sync engine delivers an event whose push straddled an outage and a refresh, and its cursor passes it", async () => {
    const h = await makeHarness();
    const local = new InMemoryEventStore();
    await local.append({ ...entry("e-engine", 1), motebit_id: h.motebitId } as EventLogEntry);
    const engine = new SyncEngine(local, h.motebitId, {
      push_patience_ms: 1_000,
      stall_timeout_ms: 10 * 60_000,
    });
    engine.connectRemote(h.remote() as never);
    relay.down = true;
    for (const s of openSockets()) s.drop();
    // A sync during the outage: the push is queued; its queue deadline fails it.
    let first = false;
    void engine.sync().then(() => (first = true));
    await untilReal(() => first, "the outage sync to end", 100);
    // The refresh (hand-off), then the relay is back; the next syncs deliver.
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    relay.down = false;
    await untilReal(() => openSockets().some((s) => s.authed), "the replacement to connect", 100);
    engine.connectRemote(h.remote() as never);
    for (let n = 0; n < 5 && engine.getCursor().last_version_clock < 1; n++) {
      let done = false;
      void engine.sync().then(() => (done = true));
      await untilReal(() => done, "a sync to end", 100);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(engine.getCursor().last_version_clock).toBe(1);
    expect(relay.pushed).toContain("e-engine");
    await h.stop();
  });
});

/**
 * Sealed commands on the spatial responder (spec/signed-request-envelope-v1.md
 * §11): it announces `sealed_commands`, answers a sealed frame with
 * `{sealed}` that opens only for the request, and refuses the plaintext
 * shape with the fixed reply.
 */
describe("spatial answers sealed commands", () => {
  async function answerFor(id: string): Promise<unknown> {
    for (let i = 0; i < 300; i++) {
      const hit = relay.responses.find((r) => r.id === id);
      if (hit) return hit.result;
      await vi.advanceTimersByTimeAsync(5);
      await new Promise((r) => realSetTimeout(r, 1));
    }
    throw new Error(`no answer for ${id}`);
  }

  async function realIdentity() {
    const { generateKeypair, bytesToHex } = await import("@motebit/encryption");
    const kp = await generateKeypair();
    identity = { publicKey: bytesToHex(kp.publicKey), privateKey: new Uint8Array(kp.privateKey) };
    return kp;
  }

  it("announces sealed_commands; a sealed answer carries no Medical text and opens for the request", async () => {
    const kp = await realIdentity();
    const { ctrl } = await started();
    const sock = relay.sockets[relay.sockets.length - 1]!;
    expect(decodeURIComponent(sock.url)).toContain("sealed_commands");
    const { prepareAgentCommandRequest } = await import("@motebit/encryption");
    const req = await prepareAgentCommandRequest({
      command: "forget",
      args: "Medical: SENTINEL",
      motebitId: "m-123",
      identityPrivateKey: kp.privateKey,
    });
    sock.deliver({ type: "command_request", id: "sealed-s", ...req.body });
    const result = await answerFor("sealed-s");
    expect(Object.keys(result as object)).toEqual(["sealed"]);
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    expect((await req.readReply(result)).kind).toBe("result");
    void ctrl;
  });

  it("an old requester's plaintext halt is refused with the fixed reply", async () => {
    const kp = await realIdentity();
    await started();
    const sock = relay.sockets[relay.sockets.length - 1]!;
    const { signAgentCommandEnvelope } = await import("@motebit/encryption");
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      motebitId: "m-123",
      identityPrivateKey: kp.privateKey,
    });
    sock.deliver({ type: "command_request", id: "plain-s", command: "halt", envelope });
    expect(await answerFor("plain-s")).toEqual({
      refused: "requires_sealed",
      summary: "this device requires sealed commands; update the requesting client",
    });
  });

  it("the same sealed frame delivered twice: the second is refused as a replay", async () => {
    const kp = await realIdentity();
    await started();
    const sock = relay.sockets[relay.sockets.length - 1]!;
    const { prepareAgentCommandRequest } = await import("@motebit/encryption");
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: "m-123",
      identityPrivateKey: kp.privateKey,
    });
    sock.deliver({ type: "command_request", id: "replay-s1", ...req.body });
    expect(Object.keys((await answerFor("replay-s1")) as object)).toEqual(["sealed"]);
    sock.deliver({ type: "command_request", id: "replay-s2", ...req.body });
    expect(await answerFor("replay-s2")).toEqual({
      refused: "replay",
      summary: "command_request rejected: replay",
    });
  });
});
