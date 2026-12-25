/**
 * #984 — the sync push doors' receipt-duplicate check is indexed.
 *
 * Both push doors used to read an identity's whole event log and `JSON.parse`
 * every row per receipt-bearing event. `hasStoredReceiptSignature`
 * (`receipt-dedup.ts`) answers through two partial indexes (migration v64).
 * Its contract is EXACT parity with that scan: the same verdict, and the same
 * throw/no-throw outcome, for every stored row. These tests pin it:
 *
 *   - parity: each fixture is judged by the helper AND by the old scan
 *     (`EventStore.query` + `.some(...)`, the code the doors ran), and the two
 *     outcomes must be equal — and equal to the stated expectation;
 *   - plan: the helper's SQL uses the indexes (a drifted expression scans);
 *   - migration: v64 builds over rows SQLite cannot parse, and a bare driver
 *     without `events` is a no-op;
 *   - doors: HTTP and WS keep the duplicate behaviour (S4, S5), and never ask
 *     the store for the whole log.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import WebSocket from "ws";
import { EventStore } from "@motebit/event-log";
import {
  SqlJsDriver,
  createMotebitDatabase,
  type DatabaseDriver,
  type MotebitDatabase,
} from "@motebit/persistence";
import type { EventLogEntry } from "@motebit/sdk";
import { EventType } from "@motebit/sdk";
import { relayMigrations } from "../migrations.js";
import {
  FALLBACK_SQL,
  FAST_PATH_SQL,
  RECEIPT_SIG_INDEX,
  UNPARSED_PAYLOAD_INDEX,
  hasStoredReceiptSignature,
} from "../receipt-dedup.js";
import type { SyncRelay } from "../index.js";
import { AUTH_HEADER, API_TOKEN, createTestRelay } from "./test-helpers.js";

const m64 = relayMigrations.find((m) => m.version === 64)!;

const A = "mote-a";
const B = "mote-b";

/** A valid JSON payload nested `depth` levels below its `x` key (SQLite's limit is 1000). */
function deepPayload(signature: string, depth: number): string {
  return `{"receipt":{"signature":${JSON.stringify(signature)}},"x":${"[".repeat(depth)}${"]".repeat(depth)}}`;
}

const MALFORMED = '{"receipt":{"signature":"m"'; // truncated
/** Raw NUL after a complete object: SQLite's json_valid stops at it and accepts; JSON.parse throws. */
const nulPayload = (signature: string) => `${JSON.stringify({ receipt: { signature } })}\u0000tail`;

interface Row {
  mid: string;
  payload: string;
  tombstoned?: boolean;
}

interface Case {
  name: string;
  rows: Row[];
  probe: { mid: string; sig: string };
  expected: boolean | "throws";
}

const sig = (s: string) => JSON.stringify({ receipt: { signature: s } });

const CASES: Case[] = [
  {
    name: "a tombstoned row counts",
    rows: [{ mid: A, payload: sig("t1"), tombstoned: true }],
    probe: { mid: A, sig: "t1" },
    expected: true,
  },
  {
    name: "a numeric signature never matches its string",
    rows: [{ mid: A, payload: '{"receipt":{"signature":123}}' }],
    probe: { mid: A, sig: "123" },
    expected: false,
  },
  {
    name: "a boolean or null signature never matches its string",
    rows: [
      { mid: A, payload: '{"receipt":{"signature":true}}' },
      { mid: A, payload: '{"receipt":{"signature":null}}' },
    ],
    probe: { mid: A, sig: "true" },
    expected: false,
  },
  {
    name: "an empty stored string matches only the empty string",
    rows: [{ mid: A, payload: sig("") }],
    probe: { mid: A, sig: "" },
    expected: true,
  },
  {
    name: "a missing receipt does not match",
    rows: [
      { mid: A, payload: '{"other":{"signature":"s"}}' },
      { mid: A, payload: '{"receipt":{}}' },
    ],
    probe: { mid: A, sig: "s" },
    expected: false,
  },
  {
    name: "a receipt that is not an object does not match",
    rows: [
      { mid: A, payload: '{"receipt":"s"}' },
      { mid: A, payload: '{"receipt":["s"]}' },
      { mid: A, payload: '{"receipt":[{"signature":"s"}]}' },
      { mid: A, payload: '{"receipt":7}' },
      { mid: A, payload: '"s"' },
      { mid: A, payload: "null" },
      { mid: A, payload: '[{"receipt":{"signature":"s"}}]' },
    ],
    probe: { mid: A, sig: "s" },
    expected: false,
  },
  {
    name: "another identity's row with the same signature does not match",
    rows: [{ mid: B, payload: sig("shared") }],
    probe: { mid: A, sig: "shared" },
    expected: false,
  },
  {
    name: "a malformed payload throws",
    rows: [{ mid: A, payload: MALFORMED }],
    probe: { mid: A, sig: "m" },
    expected: "throws",
  },
  {
    name: "escaped and unicode signatures match exactly",
    rows: [
      { mid: A, payload: sig('q"u\\o/te\n\u2028é😀') },
      { mid: A, payload: sig("lone\ud800") },
      { mid: A, payload: sig("nul\u0000inside") },
    ],
    probe: { mid: A, sig: 'q"u\\o/te\n\u2028é😀' },
    expected: true,
  },
  {
    name: "a lone surrogate matches itself only",
    rows: [{ mid: A, payload: sig("lone\ud800") }],
    probe: { mid: A, sig: "lone\ufffd" },
    expected: false,
  },
  {
    name: "an escaped NUL inside the signature matches exactly",
    rows: [{ mid: A, payload: sig("nul\u0000inside") }],
    probe: { mid: A, sig: "nul\u0000inside" },
    expected: true,
  },
  {
    name: "a prefix of a signature does not match",
    rows: [{ mid: A, payload: sig("nul\u0000inside") }],
    probe: { mid: A, sig: "nul" },
    expected: false,
  },
  {
    name: "an object signature does not match its JSON text",
    rows: [{ mid: A, payload: '{"receipt":{"signature":{"a":1}}}' }],
    probe: { mid: A, sig: '{"a":1}' },
    expected: false,
  },
  {
    name: "an array signature does not match its JSON text",
    rows: [{ mid: A, payload: '{"receipt":{"signature":[1,"x"]}}' }],
    probe: { mid: A, sig: '[1,"x"]' },
    expected: false,
  },
  {
    name: "a valid payload nested 1000 deep still matches",
    rows: [{ mid: A, payload: deepPayload("deep-1000", 1000) }],
    probe: { mid: A, sig: "deep-1000" },
    expected: true,
  },
  {
    name: "a valid payload nested 1100 deep still matches",
    rows: [{ mid: A, payload: deepPayload("deep-1100", 1100) }],
    probe: { mid: A, sig: "deep-1100" },
    expected: true,
  },
  {
    name: "a malformed row and a matching row in the same identity throw",
    rows: [
      { mid: A, payload: sig("hit") },
      { mid: A, payload: MALFORMED },
    ],
    probe: { mid: A, sig: "hit" },
    expected: "throws",
  },
  {
    name: "a matching deep row and a malformed row in the same identity throw",
    rows: [
      { mid: A, payload: deepPayload("hit", 1100) },
      { mid: A, payload: MALFORMED },
    ],
    probe: { mid: A, sig: "hit" },
    expected: "throws",
  },
  {
    name: "a raw-NUL row with no match throws",
    rows: [{ mid: A, payload: nulPayload("other") }],
    probe: { mid: A, sig: "absent" },
    expected: "throws",
  },
  {
    name: "a raw-NUL row whose signature matches throws",
    rows: [{ mid: A, payload: nulPayload("hit") }],
    probe: { mid: A, sig: "hit" },
    expected: "throws",
  },
  {
    name: "a deep row whose signature another identity holds does not match",
    rows: [{ mid: B, payload: deepPayload("cross-deep", 1100) }],
    probe: { mid: A, sig: "cross-deep" },
    expected: false,
  },
  {
    name: "a malformed row in another identity does not throw",
    rows: [
      { mid: B, payload: MALFORMED },
      { mid: A, payload: sig("mine") },
    ],
    probe: { mid: A, sig: "mine" },
    expected: true,
  },
  {
    name: "a raw-NUL row in another identity does not throw",
    rows: [{ mid: B, payload: nulPayload("x") }],
    probe: { mid: A, sig: "x" },
    expected: false,
  },
  {
    name: "duplicate keys: both read the same rows the relay writes (JSON.stringify output)",
    rows: [{ mid: A, payload: JSON.stringify({ receipt: { task_id: "t", signature: "dk" } }) }],
    probe: { mid: A, sig: "dk" },
    expected: true,
  },
];

let moteDb: MotebitDatabase;
let clock = 0;

function insertRows(rows: Row[]): void {
  const stmt = moteDb.db.prepare(
    "INSERT INTO events (event_id, motebit_id, event_type, payload, version_clock, timestamp, tombstoned) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const r of rows) {
    clock++;
    stmt.run(
      crypto.randomUUID(),
      r.mid,
      EventType.StateUpdated,
      r.payload,
      clock,
      1_760_000_000_000 + clock,
      r.tombstoned === true ? 1 : 0,
    );
  }
}

type Outcome = { kind: "value"; value: boolean } | { kind: "throws" };

/** The old door code, verbatim: read the whole log, `.some(...)` over it. */
async function oldScan(mid: string, signature: string): Promise<Outcome> {
  const eventStore = new EventStore(moteDb.eventStore);
  try {
    const existing = await eventStore.query({ motebit_id: mid });
    const isDuplicate = existing.some((e) => {
      const r = e.payload?.receipt as Record<string, unknown> | undefined;
      return r && r.signature === signature;
    });
    return { kind: "value", value: Boolean(isDuplicate) };
  } catch {
    return { kind: "throws" };
  }
}

function helper(mid: string, signature: string): Outcome {
  try {
    return { kind: "value", value: hasStoredReceiptSignature(moteDb.db, mid, signature) };
  } catch {
    return { kind: "throws" };
  }
}

const expectedOutcome = (e: Case["expected"]): Outcome =>
  e === "throws" ? { kind: "throws" } : { kind: "value", value: e };

describe("#984 hasStoredReceiptSignature — parity with the old full scan", () => {
  beforeEach(() => {
    moteDb = createMotebitDatabase(":memory:");
    m64.up(moteDb.db);
  });
  afterEach(() => {
    moteDb.close();
  });

  for (const c of CASES) {
    it(c.name, async () => {
      insertRows(c.rows);
      const old = await oldScan(c.probe.mid, c.probe.sig);
      expect(old, "the fixture's expectation is main's behaviour").toEqual(
        expectedOutcome(c.expected),
      );
      expect(helper(c.probe.mid, c.probe.sig)).toEqual(old);
    });
  }

  it("a match within one batch: a row written before the next check is seen", async () => {
    expect(helper(A, "batch")).toEqual({ kind: "value", value: false });
    insertRows([{ mid: A, payload: sig("batch") }]);
    expect(helper(A, "batch")).toEqual({ kind: "value", value: true });
    expect(await oldScan(A, "batch")).toEqual({ kind: "value", value: true });
  });

  it("every fixture row × every probe: the helper's outcome equals the old scan's", async () => {
    // Every fixture's rows in one table, each fixture under its own pair of
    // identities, probed with every signature any fixture names.
    const mids = new Set<string>();
    CASES.forEach((c, i) => {
      const rows = c.rows.map((r) => ({ ...r, mid: `${r.mid}-${i}` }));
      for (const r of rows) mids.add(r.mid);
      mids.add(`${c.probe.mid}-${i}`);
      insertRows(rows);
    });
    const sigs = new Set<string>(["absent", "123", "true", "", '{"a":1}', '[1,"x"]']);
    for (const c of CASES) sigs.add(c.probe.sig);
    let throws = 0;
    let matches = 0;
    for (const mid of mids) {
      for (const s of sigs) {
        const old = await oldScan(mid, s);
        expect(helper(mid, s), `${mid} / ${JSON.stringify(s)}`).toEqual(old);
        if (old.kind === "throws") throws++;
        else if (old.value) matches++;
      }
    }
    // The sweep exercises all three outcomes.
    expect(throws).toBeGreaterThan(0);
    expect(matches).toBeGreaterThan(0);
  });
});

describe("#984 query plan — the helper's SQL uses the v64 indexes", () => {
  beforeEach(() => {
    moteDb = createMotebitDatabase(":memory:");
    m64.up(moteDb.db);
  });
  afterEach(() => {
    moteDb.close();
  });

  function plan(sql: string, ...params: unknown[]): string {
    const rows = moteDb.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string;
    }>;
    return rows.map((r) => r.detail).join("\n");
  }

  it("the fast path is one seek on the covering receipt-signature index", () => {
    expect(plan(FAST_PATH_SQL, A, "s")).toContain(`USING COVERING INDEX ${RECEIPT_SIG_INDEX}`);
  });

  it("the fallback reads the unparsed-payload index", () => {
    expect(plan(FALLBACK_SQL, A)).toContain(`USING INDEX ${UNPARSED_PAYLOAD_INDEX}`);
  });
});

describe("#984 migration v64 — relay_receipt_signature_index", () => {
  it("builds over a malformed row, an 1100-deep row and a raw-NUL row without throwing", () => {
    const db = createMotebitDatabase(":memory:");
    try {
      moteDb = db;
      insertRows([
        { mid: A, payload: MALFORMED },
        { mid: A, payload: deepPayload("d", 1100) },
        { mid: A, payload: nulPayload("n") },
        { mid: A, payload: '{"receipt":{"signature":{"a":1}}}' },
        { mid: A, payload: sig("ok") },
      ]);
      expect(() => m64.up(db.db)).not.toThrow();
      const names = (
        db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(names).toContain(RECEIPT_SIG_INDEX);
      expect(names).toContain(UNPARSED_PAYLOAD_INDEX);
      // Re-running is idempotent.
      expect(() => m64.up(db.db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("a bare driver without an events table is a no-op", async () => {
    const bare: DatabaseDriver = await SqlJsDriver.open(":memory:");
    try {
      expect(() => m64.up(bare)).not.toThrow();
      const count = bare.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get() as { n: number };
      expect(count.n).toBe(0);
    } finally {
      bare.close();
    }
  });
});

// ── the doors ────────────────────────────────────────────────────────────

describe("#984 push doors — duplicate behaviour kept, the whole log never read", () => {
  let relay: SyncRelay;
  let server: ReturnType<typeof serve>;
  let port: number;
  let n = 1;

  beforeAll(async () => {
    relay = await createTestRelay({ enableDeviceAuth: false });
    server = serve({ fetch: relay.app.fetch, port: 0, hostname: "127.0.0.1" });
    (relay.app as Hono & { injectWebSocket: (s: unknown) => void }).injectWebSocket(server);
    await new Promise<void>((r) => {
      if (server.listening) r();
      else server.once("listening", () => r());
    });
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await relay.close();
    await new Promise<void>((r) => server.close(() => r()));
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function entry(mid: string, payload: Record<string, unknown>): EventLogEntry {
    n++;
    return {
      event_id: crypto.randomUUID(),
      motebit_id: mid,
      event_type: EventType.StateUpdated,
      payload,
      version_clock: n,
      timestamp: 1_760_000_000_000 + n,
      tombstoned: false,
    } as EventLogEntry;
  }

  const withReceipt = (mid: string, s: string) =>
    entry(mid, { receipt: { signature: s, task_id: "t" } });

  async function push(
    mid: string,
    events: EventLogEntry[],
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await relay.app.request(`/sync/${mid}/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADER },
      body: JSON.stringify({ events }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function wsPush(mid: string, events: EventLogEntry[]): Promise<Record<string, unknown>> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sync/${mid}?token=${API_TOKEN}`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const ack = new Promise<Record<string, unknown>>((resolve) => {
        ws.on("message", (d: Buffer) => {
          const m = JSON.parse(d.toString("utf8")) as Record<string, unknown>;
          if (m.type === "ack") resolve(m);
        });
      });
      ws.send(JSON.stringify({ type: "push", events }));
      return await ack;
    } finally {
      ws.terminate();
    }
  }

  function storedCount(mid: string): number {
    return (
      relay.moteDb.db.prepare("SELECT COUNT(*) AS n FROM events WHERE motebit_id = ?").get(mid) as {
        n: number;
      }
    ).n;
  }

  it("HTTP: a re-pushed receipt is skipped and counted; an all-duplicate push says so", async () => {
    const mid = crypto.randomUUID();
    const s = `sig-${crypto.randomUUID()}`;
    const first = await push(mid, [withReceipt(mid, s)]);
    expect(first.body).toMatchObject({ accepted: 1, duplicates: 0 });

    const mixed = await push(mid, [withReceipt(mid, s), entry(mid, { n: 1 })]);
    expect(mixed.status).toBe(200);
    expect(mixed.body).toMatchObject({ accepted: 1, duplicates: 1 });

    const dup = await push(mid, [withReceipt(mid, s)]);
    expect(dup.status).toBe(200);
    expect(dup.body).toMatchObject({ motebit_id: mid, accepted: 0, duplicate: true });
    expect(storedCount(mid)).toBe(2);
  });

  it("HTTP: a duplicate inside one batch is caught (S4)", async () => {
    const mid = crypto.randomUUID();
    const s = `sig-${crypto.randomUUID()}`;
    const res = await push(mid, [withReceipt(mid, s), withReceipt(mid, s)]);
    expect(res.body).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(storedCount(mid)).toBe(1);
  });

  it("HTTP: another identity's receipt signature is not a duplicate (S1)", async () => {
    const other = crypto.randomUUID();
    const mid = crypto.randomUUID();
    const s = `sig-${crypto.randomUUID()}`;
    await push(other, [withReceipt(other, s)]);
    const res = await push(mid, [withReceipt(mid, s)]);
    expect(res.body).toMatchObject({ accepted: 1, duplicates: 0 });
  });

  it("HTTP: a stored malformed row still fails a receipt push with 500, as the old scan did", async () => {
    const mid = crypto.randomUUID();
    relay.moteDb.db
      .prepare(
        "INSERT INTO events (event_id, motebit_id, event_type, payload, version_clock, timestamp, tombstoned) VALUES (?, ?, ?, ?, ?, ?, 0)",
      )
      .run(crypto.randomUUID(), mid, EventType.StateUpdated, MALFORMED, 1, 1);
    const res = await relay.app.request(`/sync/${mid}/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADER },
      body: JSON.stringify({ events: [withReceipt(mid, "x")] }),
    });
    expect(res.status).toBe(500);
  });

  it("WS: a re-pushed receipt and an in-frame duplicate are skipped", async () => {
    const mid = crypto.randomUUID();
    const s = `sig-${crypto.randomUUID()}`;
    const first = await wsPush(mid, [withReceipt(mid, s), withReceipt(mid, s)]);
    expect(first.accepted).toBe(1);
    const again = await wsPush(mid, [withReceipt(mid, s), entry(mid, { n: 2 })]);
    expect(again.accepted).toBe(1);
    expect(storedCount(mid)).toBe(2);
  });

  it("neither door asks the event store for the whole log while deduplicating N receipts", async () => {
    const mid = crypto.randomUUID();
    const N = 25;
    const spy = vi.spyOn(relay.moteDb.eventStore, "query");
    const batch = Array.from({ length: N }, (_, i) => withReceipt(mid, `sig-${mid}-${i}`));
    const http = await push(mid, batch);
    expect(http.body).toMatchObject({ accepted: N, duplicates: 0 });
    const ws = await wsPush(
      mid,
      Array.from({ length: N }, (_, i) => withReceipt(mid, `sig-${mid}-ws-${i}`)),
    );
    expect(ws.accepted).toBe(N);
    // Re-push both: every event is a duplicate, still no whole-log read.
    const dup = await push(mid, batch);
    expect(dup.body).toMatchObject({ accepted: 0, duplicate: true });
    expect(spy).not.toHaveBeenCalled();
  });
});
