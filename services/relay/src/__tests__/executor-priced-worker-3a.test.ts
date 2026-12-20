/**
 * #923 PR 3a — pins beside the CP1 cells (`executor-is-priced-worker.test.ts`)
 * for the parts of PR 3a no cell reaches:
 *
 *   - Phase 3 (the HTTP MCP fallback) applies the free filter: with the only
 *     free worker unreachable, a priced registered worker is never handed a
 *     routing request through the fallback (mutant M5);
 *   - `localFreeFor` reads exactly `getListingUnitCost`'s rules (the oracle):
 *     the free filter and the price a pinned task holds cannot disagree;
 *   - the boot alarm (design §4.6): a relay booting over a queue holding
 *     unpinned priced entries logs `straddle.unpinned_priced_entry_present`
 *     with exactly the census's ids, and over a clear queue logs nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { PLATFORM_FEE_RATE } from "@motebit/protocol";
import { getListingUnitCost, submissionTerms } from "../tasks.js";
import { localFreeFor, peerFreeFor } from "../free-for.js";
import { createTestRelay } from "./test-helpers.js";
import {
  CAP,
  CAP2,
  fakeSocket,
  list,
  taskRequestsIn,
  waitFor,
  newAgent,
  newRelay,
  recordingServer,
  runCleanups,
  cleanups,
  sleep,
  submit,
  setRawPricing,
} from "./executor-is-priced-worker.fixtures.js";
import { COUNTED, NOT_COUNTED, seededRelayDbFile, tempDir } from "./straddle-census.fixtures.js";

const logLines: string[] = [];
beforeEach(() => {
  logLines.length = 0;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    vi.spyOn(stream, "write").mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: never[]
    ) => {
      logLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return write(chunk, ...rest);
    }) as typeof stream.write);
  }
});
afterEach(async () => {
  await runCleanups();
  vi.restoreAllMocks();
});

describe("#923 PR 3a: Phase 3 runs a routing request only on a free worker", () => {
  it("with the only free worker unreachable, a priced registered worker is never handed the task by the MCP fallback", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    // Free, listed, but nothing can reach it (no endpoint, no socket): it
    // keeps the request meetable (201), Phase 1 selects it and cannot route.
    const g = await newAgent(relay);
    await list(relay, g, { unitCost: 0 });
    // Priced, registered with an MCP endpoint: Phase 3's registry set.
    const c = await newAgent(relay);
    const cMcp = await recordingServer();
    await list(relay, c, { unitCost: 0.5, endpoint: cMcp.url });
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await sleep(400);
    expect(cMcp.requests, "priced C is never forwarded a routing request").toEqual([]);
  });
});

describe("#923 PR 3a: Phase 1 applies its limit after the free filter", () => {
  // Cell 19 cannot see M29 alone: its free worker has an MCP endpoint, so
  // Phase 3 (now free-filtered) rescues the task when Phase 1 misses it. Here
  // the free worker is reachable ONLY by its socket, which only Phase 1 uses.
  it("25 priced listings, then a free socket-only worker: Phase 1 finds it and hands it the task", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    for (let i = 0; i < 25; i++) {
      const a = await newAgent(relay);
      await list(relay, a, { unitCost: 0.5 });
    }
    const d = await newAgent(relay);
    await list(relay, d, { unitCost: 0 }); // no endpoint: the registry row carries ''
    const dSock = fakeSocket(relay, d.motebitId);
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(
      await waitFor(() => taskRequestsIn(dSock.frames).includes(s.body.task_id as string)),
      "the free worker beyond the first 20 listings takes the task",
    ).toBe(true);
  }, 60_000);
});

describe("#923 PR 3a: localFreeFor reads getListingUnitCost's rules", () => {
  it("free ⟺ the price getListingUnitCost reads is 0, per capability and summed", async () => {
    const relay = await newRelay();
    const a = await newAgent(relay);
    await list(relay, a, { caps: [CAP, CAP2], unitCost: 0 });
    const listings: string[] = [
      "[]",
      JSON.stringify([{ capability: CAP, unit_cost: 0 }]),
      JSON.stringify([{ capability: CAP, unit_cost: 0.5 }]),
      JSON.stringify([{ capability: CAP2, unit_cost: 0.5 }]), // CAP unlisted on a priced agent
      JSON.stringify([{ capability: CAP2, unit_cost: 0 }]), // CAP unlisted on a free agent
      JSON.stringify([
        { capability: CAP, unit_cost: 0 },
        { capability: CAP2, unit_cost: 0.25 },
      ]),
      JSON.stringify([null, { capability: CAP, unit_cost: 0.5 }]), // malformed: 0 until PR 6
      "{}",
      "not json",
    ];
    for (const pricing of listings) {
      setRawPricing(relay, a.motebitId, pricing);
      for (const cap of [CAP, CAP2]) {
        expect(localFreeFor(pricing, [cap]), `${pricing} / ${cap}`).toBe(
          getListingUnitCost(relay.moteDb, a.motebitId, cap) === 0,
        );
      }
      expect(localFreeFor(pricing, [CAP, CAP2]), `${pricing} / both`).toBe(
        getListingUnitCost(relay.moteDb, a.motebitId, CAP) === 0 &&
          getListingUnitCost(relay.moteDb, a.motebitId, CAP2) === 0,
      );
      expect(localFreeFor(pricing, []), `${pricing} / summed`).toBe(
        getListingUnitCost(relay.moteDb, a.motebitId) === 0,
      );
    }
    // No listing at all prices at 0 (the stated PR 7 gap).
    relay.moteDb.db
      .prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?")
      .run(a.motebitId);
    expect(getListingUnitCost(relay.moteDb, a.motebitId, CAP)).toBe(0);
    expect(localFreeFor(null, [CAP])).toBe(true);
  });

  it("peerFreeFor: null, absent and unreadable pricing are not free; [] is", () => {
    expect(peerFreeFor(null, [CAP])).toBe(false);
    expect(peerFreeFor(undefined, [CAP])).toBe(false);
    expect(peerFreeFor("[]" as never, [CAP])).toBe(false);
    expect(peerFreeFor([null as never], [CAP])).toBe(false);
    expect(peerFreeFor([], [CAP])).toBe(true);
    expect(
      peerFreeFor([{ capability: CAP2, unit_cost: 0.5, currency: "USD", per: "task" }], [CAP]),
    ).toBe(false);
  });

  it("a routing request is priced 0 by the one reading even when the path agent is priced", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0.5 });
    const t = submissionTerms(
      relay.moteDb,
      p.motebitId,
      p.motebitId,
      { required_capabilities: [CAP] },
      PLATFORM_FEE_RATE,
    );
    expect(t.ok && t.routingRequest && t.price.grossMicro === 0 && t.pin === null).toBe(true);
  });
});

describe("#923 PR 3a: the boot alarm", () => {
  const alarmLines = () =>
    logLines.filter((l) => l.includes('"straddle.unpinned_priced_entry_present"'));

  it("a relay booting over unpinned priced entries names exactly the census's ids", async () => {
    const t = tempDir("boot-alarm");
    cleanups.push(async () => t.cleanup());
    const path = join(t.dir, "relay.db");
    await seededRelayDbFile(path);
    logLines.length = 0;
    const relay = await createTestRelay({ dbPath: path });
    cleanups.push(() => relay.close());
    const lines = alarmLines();
    expect(lines, "one alarm line at boot").toHaveLength(1);
    const logged = JSON.parse(lines[0]!.trim()) as { count: number; task_ids: string[] };
    expect(logged.count).toBe(COUNTED.length);
    expect([...logged.task_ids].sort()).toEqual(COUNTED.map((c) => c.task_id).sort());
    for (const id of NOT_COUNTED) expect(logged.task_ids).not.toContain(id);
  });

  it("a relay booting over a clear queue raises no alarm", async () => {
    const t = tempDir("boot-alarm-clear");
    cleanups.push(async () => t.cleanup());
    const path = join(t.dir, "relay.db");
    await seededRelayDbFile(path, false);
    logLines.length = 0;
    const relay = await createTestRelay({ dbPath: path });
    cleanups.push(() => relay.close());
    expect(alarmLines()).toEqual([]);
    expect(logLines.filter((l) => l.includes('"straddle.boot_census_failed"'))).toEqual([]);
  });
});
