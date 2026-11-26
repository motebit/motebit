/**
 * The capabilities read is restored on the daemon, `serve` and an unbound
 * REPL (design runtime-relay-binding 4b §3.5, §4): each binds the configured
 * relay with `tools: false, invokeCapability: false`, so the runtime's
 * hardware-attestation fetcher names that relay, while no delegation tool,
 * no tap path and no plan-step adapter appear.
 *
 * A real runtime; the relay is a stubbed fetch on a `.invalid` host. The
 * daemon and `serve` share `bindRelayForCapabilitiesRead` (both call sites
 * in daemon.ts use it; the gate's sibling scan is the static half).
 *
 * Red on main: main bound nothing on these paths, so the runtime had no
 * relay to name and the fetcher was never invoked.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "@motebit/runtime";
import { InMemoryEventStore } from "@motebit/event-log";
import { bindRelayForCapabilitiesRead } from "../capabilities-relay-binding.js";
import { startReplRelay } from "../repl-relay.js";

const RELAY = "https://relay-cap.invalid";
const ME = "44444444-4444-4444-8444-444444444444";

function runtime(): MotebitRuntime {
  return new MotebitRuntime(
    { motebitId: ME, tickRateHz: 0 },
    { storage: createInMemoryStorage(), renderer: new NullRenderer() },
  );
}

/**
 * The relay the runtime's trust bump hands its hardware-attestation fetcher
 * (`capabilitiesRelayUrl`): the bound relay, or null (nothing is fetched).
 */
function capabilitiesRelayOf(rt: MotebitRuntime): string | null {
  return (rt as unknown as { trustDeps: { capabilitiesRelayUrl: string | null } }).trustDeps
    .capabilitiesRelayUrl;
}

function noDelegationSurface(rt: MotebitRuntime): void {
  for (const tool of ["delegate_to_agent", "discover_agents", "retrieve_task_result"]) {
    expect(rt.relayBoundToolStatus(tool)).toBe("unregistered");
  }
  expect(rt.listHeldPlanSteps()).toEqual([]);
  const engine = (rt as unknown as { planEngine: { config: { delegationAdapter?: unknown } } })
    .planEngine;
  expect(engine.config.delegationAdapter).toBeUndefined();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the daemon / serve capabilities binding", () => {
  it("binds the configured relay with no delegation tool, no tap and no plan-step adapter", async () => {
    const rt = runtime();
    bindRelayForCapabilitiesRead(rt, {
      syncUrl: RELAY,
      operator: undefined,
      motebitId: ME,
      deviceId: undefined,
      privateKey: () => undefined,
    });

    expect(rt.getDelegationRelay()).toEqual({ url: RELAY, pinned: false });
    expect(capabilitiesRelayOf(rt)).toBe(RELAY);
    noDelegationSurface(rt);
  });
});

describe("an unbound REPL (no key, no operator token)", () => {
  it("binds the configured relay for the capabilities read only", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    const rt = runtime();
    const push = await startReplRelay({
      runtime: rt,
      config: {} as never,
      syncUrl: RELAY,
      motebitId: ME,
      eventStore: new InMemoryEventStore(),
      privateKeyBytes: undefined,
      deviceId: undefined,
      devicePublicKey: undefined,
      relayPublicKey: undefined,
      log: () => {},
      warn: () => {},
      pushIntervalMs: 60_000,
    });
    push?.stop();

    expect(rt.getDelegationRelay()?.url).toBe(RELAY);
    expect(capabilitiesRelayOf(rt)).toBe(RELAY);
    noDelegationSurface(rt);
  });
});
