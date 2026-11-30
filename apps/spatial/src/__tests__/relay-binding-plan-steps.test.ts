/**
 * Spatial binds the runtime's relay for plan steps and the capabilities
 * read, and leaves nothing bound to a relay it has left (design
 * runtime-relay-binding 4b §3.2, §4).
 *
 * The real SpatialSyncController over a runtime whose relay binding and
 * plan engine are a REAL MotebitRuntime's (the other runtime methods the
 * controller touches are inert). Relays are a stubbed fetch on `.invalid`
 * hosts. Plan steps are seeded in the runtime's plan store and driven
 * through its plan engine, so a step reaches whatever adapter the runtime
 * holds. These run the socket-less paths (delegation only, and the
 * sync-setup-failure fallback); the socket path binds the same way.
 *
 * Red on main: main never bound the relay from spatial and installed its own
 * adapters with `setDelegationAdapter`, which nothing ever cleared, so a plan
 * step after a relay change, an early return or a Disconnect still reached A.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const hoisted = vi.hoisted(() => ({ failSyncKey: false }));

vi.mock("@motebit/runtime", async () => {
  const actual = await vi.importActual<object>("@motebit/runtime");
  return {
    ...actual,
    cmdSelfTest: vi.fn(async () => ({ summary: "ok", data: { status: "passed" } })),
  };
});

vi.mock("@motebit/browser-persistence", () => ({
  IdbConversationStore: class {},
  IdbConversationSyncStore: class {},
  IdbPlanStore: class {},
  IdbPlanSyncStore: class {},
}));

vi.mock("@motebit/core-identity", async () => ({
  ...(await vi.importActual<object>("@motebit/core-identity")),
  registerDeviceWithRelay: vi.fn(async () => ({ ok: true, created: false, registered_at: 1 })),
}));

vi.mock("@motebit/encryption", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@motebit/encryption");
  return {
    ...actual,
    deriveSyncEncryptionKey: vi.fn(async (k: Uint8Array) => {
      if (hoisted.failSyncKey) throw new Error("sync key unavailable");
      return (actual.deriveSyncEncryptionKey as (k: Uint8Array) => Promise<Uint8Array>)(k);
    }),
  };
});

import { SpatialSyncController } from "../sync-controller";
import type { SpatialSyncControllerDeps } from "../sync-controller";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "@motebit/runtime";

const ME = "m-spatial";
const RELAY_A = "https://relay-a.invalid";
const RELAY_B = "https://relay-b.invalid";

interface Req {
  relay: "A" | "B";
  method: string;
  path: string;
}
let requests: Req[];

function stubRelays(): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const relay = url.startsWith(RELAY_A) ? "A" : url.startsWith(RELAY_B) ? "B" : null;
    if (relay == null) return new Response("", { status: 503 });
    const path = new URL(url).pathname;
    const method = init?.method ?? "GET";
    requests.push({ relay, method, path });
    if (method === "POST" && /^\/agent\/[^/]+\/task$/.test(path)) {
      return new Response(JSON.stringify({ task_id: `task-${relay}` }), { status: 201 });
    }
    if (/^\/agent\/[^/]+\/task\//.test(path)) {
      return new Response(JSON.stringify({ task: { status: "running" }, receipt: null }));
    }
    return new Response("{}", { status: 200 });
  });
}

interface Harness {
  real: MotebitRuntime;
  ctrl: SpatialSyncController;
  settings: { relayUrl: string; showNetwork: boolean };
  /** Hold the next token mint until released. */
  holdNextMint(): () => void;
  priv: { key: Uint8Array | null };
}

function harness(): Harness {
  const real = new MotebitRuntime(
    { motebitId: ME, tickRateHz: 0 },
    { storage: createInMemoryStorage(), renderer: new NullRenderer() },
  );
  const runtime = {
    getToolRegistry: () => ({ list: () => [] }),
    bindRelay: (b: Parameters<MotebitRuntime["bindRelay"]>[0]) => real.bindRelay(b),
    unbindRelay: () => real.unbindRelay(),
    getDelegationRelay: () => real.getDelegationRelay(),
    // Forwarded so the same harness runs main's controller (which installed
    // its own adapters); the 4b controller never calls it.
    setDelegationAdapter: (a: Parameters<MotebitRuntime["setDelegationAdapter"]>[0]) =>
      real.setDelegationAdapter(a),
    connectSync: vi.fn(),
    startSync: vi.fn(),
    sync: { onStatusChange: vi.fn(() => () => {}), stop: vi.fn() },
    getPrecision: () => ({ explorationDrive: 0.5 }),
    recoverDelegatedSteps: async function* () {},
  };
  const settings = { relayUrl: RELAY_A, showNetwork: true };
  const priv: { key: Uint8Array | null } = { key: null };
  let hold: Promise<void> | null = null;
  const h: Harness = {
    real,
    settings,
    priv,
    holdNextMint() {
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      return release;
    },
    ctrl: null as unknown as SpatialSyncController,
  };
  const deps: SpatialSyncControllerDeps = {
    getRuntime: () => runtime as never,
    getMotebitId: () => ME,
    getDeviceId: () => "d-1",
    getPublicKey: () => "a".repeat(64),
    getNetworkSettings: () => ({ ...settings }),
    getStorage: () => null,
    getPlanStore: () => null,
    getPrivKey: () => priv.key,
    clearPrivKey: () => {
      priv.key = null;
    },
    getTokenFactory: () => async () => {
      if (hold != null) {
        const h2 = hold;
        hold = null;
        await h2;
      }
      return "tok";
    },
  };
  h.ctrl = new SpatialSyncController(deps);
  return h;
}

/** Seed a one-step delegated plan and start it; returns when it has had time to submit. */
async function planStep(real: MotebitRuntime, planId: string): Promise<void> {
  const rt = real as unknown as {
    planStore: { savePlan(p: unknown): void; saveStep(s: unknown): void };
    planEngine: { executePlan(id: string, deps: unknown): AsyncGenerator<unknown> };
  };
  rt.planStore.savePlan({
    plan_id: planId,
    goal_id: `goal-${planId}`,
    motebit_id: ME,
    title: "Hire",
    status: "active",
    created_at: Date.now(),
    updated_at: Date.now(),
    current_step_index: 0,
    total_steps: 1,
    sensitivity: "personal",
  });
  rt.planStore.saveStep({
    step_id: `${planId}-s1`,
    plan_id: planId,
    ordinal: 0,
    description: "remote",
    prompt: "do it",
    depends_on: [],
    optional: false,
    required_capabilities: ["stdio_mcp"],
    status: "pending",
    result_summary: null,
    error_message: null,
    tool_calls_made: 0,
    started_at: null,
    completed_at: null,
    retry_count: 0,
    updated_at: 0,
  });
  void (async () => {
    for await (const _c of rt.planEngine.executePlan(planId, {})) {
      // drain
    }
  })();
  await new Promise((r) => setTimeout(r, 30));
}

const taskPosts = (from: number): Req[] =>
  requests.slice(from).filter((r) => r.method === "POST" && /^\/agent\/[^/]+\/task$/.test(r.path));

beforeEach(() => {
  requests = [];
  hoisted.failSyncKey = false;
  stubRelays();
  const store = new Map<string, string>();
  // The once-per-device onboarding self-test is not under test here.
  store.set("motebit:self-test-done", "true");
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("spatial: the relay binding follows the settings (design 4b)", () => {
  it("binds for plan steps and the capabilities read only: no delegation tool, no taps", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_A);
    expect(h.real.getToolRegistry().has("delegate_to_agent")).toBe(false);
    await planStep(h.real, "p-a");
    expect(taskPosts(0).map((r) => r.relay)).toEqual(["A"]);
    await h.ctrl.disconnectRelay();
  });

  it("settings change to B, then connectRelay returns early (sync off): a plan step reaches nothing", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    h.settings.relayUrl = RELAY_B;
    h.settings.showNetwork = false;
    await h.ctrl.connectRelay();

    expect(h.real.getDelegationRelay()).toBeNull();
    const at = requests.length;
    await planStep(h.real, "p-off");
    expect(taskPosts(at)).toEqual([]);
  });

  it("settings change to B, then connectRelay returns early (no key): a plan step reaches nothing", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    h.settings.relayUrl = RELAY_B;
    const deps = (h.ctrl as unknown as { deps: SpatialSyncControllerDeps }).deps;
    deps.getTokenFactory = () => null;
    await h.ctrl.connectRelay();

    expect(h.real.getDelegationRelay()).toBeNull();
    const at = requests.length;
    await planStep(h.real, "p-nokey");
    expect(taskPosts(at)).toEqual([]);
  });

  it("the delegation-only fallback after a relay change binds B only", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    h.settings.relayUrl = RELAY_B;
    await h.ctrl.connectRelay();

    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_B);
    const at = requests.length;
    await planStep(h.real, "p-b");
    expect(taskPosts(at).map((r) => r.relay)).toEqual(["B"]);
    await h.ctrl.disconnectRelay();
  });

  it("the sync-failure fallback after a relay change binds B only", async () => {
    const h = harness();
    h.priv.key = new Uint8Array(32).fill(7);
    hoisted.failSyncKey = true;
    await h.ctrl.connectRelay();
    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_A);
    h.settings.relayUrl = RELAY_B;
    await h.ctrl.connectRelay();

    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_B);
    const at = requests.length;
    await planStep(h.real, "p-b2");
    expect(taskPosts(at).map((r) => r.relay)).toEqual(["B"]);
    await h.ctrl.disconnectRelay();
  });
});

describe("spatial: a stale connect binds nothing", () => {
  it("a startup connect to A held, a settings change to B binds, then A resumes: B stays bound (delegation-only fallback)", async () => {
    const h = harness();
    const release = h.holdNextMint();
    const stale = h.ctrl.connectRelay(); // startup connect to A, held at its token mint
    await new Promise((r) => setTimeout(r, 5));
    await h.ctrl.disconnectRelay();
    h.settings.relayUrl = RELAY_B;
    await h.ctrl.connectRelay();
    release(); // A resumes
    await stale;

    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_B);
    const at = requests.length;
    await planStep(h.real, "p-stale");
    expect(taskPosts(at).map((r) => r.relay)).toEqual(["B"]);
    await h.ctrl.disconnectRelay();
  });

  it("the same with the sync-failure fallback, and with no Disconnect between", async () => {
    const h = harness();
    h.priv.key = new Uint8Array(32).fill(7);
    hoisted.failSyncKey = true;
    const release = h.holdNextMint();
    const stale = h.ctrl.connectRelay();
    await new Promise((r) => setTimeout(r, 5));
    h.settings.relayUrl = RELAY_B;
    await h.ctrl.connectRelay();
    release();
    await stale;

    expect(h.real.getDelegationRelay()?.url).toBe(RELAY_B);
    const at = requests.length;
    await planStep(h.real, "p-stale2");
    expect(taskPosts(at).map((r) => r.relay)).toEqual(["B"]);
    await h.ctrl.disconnectRelay();
  });
});

describe("spatial: Disconnect leaves nothing bound", () => {
  it("after a connect: nothing stays bound and no plan step reaches A", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    await h.ctrl.disconnectRelay();

    expect(h.real.getDelegationRelay()).toBeNull();
    const at = requests.length;
    await planStep(h.real, "p-disc");
    expect(taskPosts(at)).toEqual([]);
  });

  it("after a connect that returned early: nothing stays bound and no plan step reaches A", async () => {
    const h = harness();
    await h.ctrl.connectRelay();
    h.settings.showNetwork = false;
    await h.ctrl.connectRelay(); // early return
    await h.ctrl.disconnectRelay();

    expect(h.real.getDelegationRelay()).toBeNull();
    const at = requests.length;
    await planStep(h.real, "p-disc2");
    expect(taskPosts(at)).toEqual([]);
  });

  it("Disconnect while a connect is still in flight: the connect binds nothing", async () => {
    const h = harness();
    const release = h.holdNextMint();
    const connecting = h.ctrl.connectRelay();
    await new Promise((r) => setTimeout(r, 5));
    await h.ctrl.disconnectRelay();
    release();
    await connecting;

    expect(h.real.getDelegationRelay()).toBeNull();
    const at = requests.length;
    await planStep(h.real, "p-disc3");
    expect(taskPosts(at)).toEqual([]);
  });
});
