/**
 * Local memory redaction on the mobile (expo-sqlite) event store, over a
 * mocked `expo-sqlite` handle backed by a real SQLite FILE (better-sqlite3,
 * resolved from @motebit/persistence — the expo-sqlite-sync-cursor seam): a
 * signed delete leaves no content of the node in the event log, and a
 * replayed `memory_formed` for the deleted node is stored redacted.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("expo-sqlite", () => ({ openDatabaseSync: vi.fn() }));

import { ExpoSqliteEventStore } from "../adapters/expo-sqlite.js";
import { MOBILE_MIGRATIONS } from "../adapters/expo-sqlite-migrations.js";
import { EventStore } from "@motebit/event-log";
import { InMemoryMemoryStorage, MemoryGraph } from "@motebit/memory-graph";
import { DeleteManager, InMemoryAuditLog } from "@motebit/privacy-layer";
import { EventType, SensitivityLevel } from "@motebit/sdk";
import type { EventLogEntry, MotebitId } from "@motebit/sdk";

interface BetterDb {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...p: unknown[]): { changes: number };
    all(...p: unknown[]): unknown[];
    get(...p: unknown[]): unknown;
  };
}
// The mobile tsconfig carries no Node types (it targets React Native), so
// Node built-ins are loaded through non-literal specifiers.
const load = (m: string) => import(/* @vite-ignore */ m) as Promise<Record<string, unknown>>;
const { createRequire } = (await load("node:module")) as {
  createRequire: (path: string) => (id: string) => unknown;
};
const fs = (await load("node:fs")) as {
  mkdtempSync: (p: string) => string;
  rmSync: (p: string, o: { recursive: boolean; force: boolean }) => void;
};
const os = (await load("node:os")) as { tmpdir: () => string };
const requireFromPersistence = createRequire(
  decodeURIComponent(
    new URL("../../../../packages/persistence/package.json", import.meta.url).pathname,
  ),
);
const Database = requireFromPersistence("better-sqlite3") as new (path: string) => BetterDb;

const MOTEBIT_ID = "motebit-1";
const SECRET = "SECRET-DIAGNOSIS-XYZ";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

function fileHandle(withTombstoneMigration = true) {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/motebit-expo-redaction-`);
  const db = new Database(`${dir}/motebit.db`);
  cleanup.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, motebit_id TEXT NOT NULL, device_id TEXT,
    event_type TEXT NOT NULL, payload TEXT NOT NULL, version_clock INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0
  )`);
  // The tombstone set, from the mobile migration that adds it.
  if (withTombstoneMigration)
    for (const sql of MOBILE_MIGRATIONS.find((m) => m.version === 32)!.statements) db.exec(sql);
  return {
    runSync: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params),
    getAllSync: (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    getFirstSync: (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) ?? null,
  };
}

describe("ExpoSqliteEventStore local memory redaction (file-backed)", () => {
  it("a signed delete redacts the node's content from the event log; replay stays redacted", async () => {
    const eventStore = new EventStore(new ExpoSqliteEventStore(fileHandle() as never));
    const graph = new MemoryGraph(new InMemoryMemoryStorage(), eventStore, MOTEBIT_ID);
    const deletes = new DeleteManager(graph, eventStore, new InMemoryAuditLog(), MOTEBIT_ID, {
      motebitId: MOTEBIT_ID as MotebitId,
      // An Ed25519 private key is a 32-byte seed.
      privateKey: crypto.getRandomValues(new Uint8Array(32)),
    });

    const node = await graph.formMemory(
      {
        content: SECRET,
        confidence: 0.9,
        sensitivity: SensitivityLevel.Medical,
        source: "user_stated",
      },
      [1, 0],
    );
    await eventStore.appendWithClock({
      event_id: "consolidated-1",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryConsolidated,
      payload: {
        action: "reject",
        existing_node_id: node.node_id,
        new_node_id: null,
        reason: `duplicate of "${SECRET}"`,
      },
      tombstoned: false,
    });
    const original = (await eventStore.query({ motebit_id: MOTEBIT_ID })).find(
      (e) => e.event_type === EventType.MemoryFormed,
    )!;
    const originalCopy: EventLogEntry = { ...original, payload: { ...original.payload } };

    await deletes.deleteMemory(node.node_id, "user_request");

    const after = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(after)).not.toContain(SECRET);
    const formed = after.find((e) => e.event_id === original.event_id)!;
    expect(formed.version_clock).toBe(original.version_clock);
    expect(formed.payload).toMatchObject({ content: "[REDACTED]", redacted_reason: "deleted" });
    expect(after.find((e) => e.event_id === "consolidated-1")!.payload.reason).toBe("[REDACTED]");

    await eventStore.append(originalCopy);
    await eventStore.append({ ...originalCopy, event_id: "peer-copy", version_clock: 99 });
    const replayed = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(replayed)).not.toContain(SECRET);
    expect(replayed.find((e) => e.event_id === "peer-copy")!.payload.content).toBe("[REDACTED]");
    expect(await graph.getNode(node.node_id)).toBeNull();
  });

  it("after compaction, a re-pulled memory_formed (same id and a new id) is stored redacted", async () => {
    const store = new ExpoSqliteEventStore(fileHandle() as never);
    const formed: EventLogEntry = {
      event_id: "f",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: SECRET },
      tombstoned: false,
    };
    await store.append(formed);
    await store.redactMemoryContent(MOTEBIT_ID, "n1");
    await store.compact(MOTEBIT_ID, 100);
    await store.append(formed);
    await store.append({ ...formed, event_id: "re-pulled-new-id", version_clock: 2 });
    const after = await store.query({ motebit_id: MOTEBIT_ID });
    expect(after).toHaveLength(2);
    expect(JSON.stringify(after)).not.toContain(SECRET);
    // An unrelated node is not touched.
    await store.append({
      ...formed,
      event_id: "n10",
      version_clock: 3,
      payload: { node_id: "n10", content: "keep me" },
    });
    expect(JSON.stringify(await store.query({ motebit_id: MOTEBIT_ID }))).toContain("keep me");
  });

  it("a store whose file never ran the tombstone migration still forms and deletes (table ensured before first use)", async () => {
    const eventStore = new EventStore(new ExpoSqliteEventStore(fileHandle(false) as never));
    const graph = new MemoryGraph(new InMemoryMemoryStorage(), eventStore, MOTEBIT_ID);
    const deletes = new DeleteManager(graph, eventStore, new InMemoryAuditLog(), MOTEBIT_ID, {
      motebitId: MOTEBIT_ID as MotebitId,
      privateKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const node = await graph.formMemory(
      {
        content: SECRET,
        confidence: 0.9,
        sensitivity: SensitivityLevel.Medical,
        source: "user_stated",
      },
      [1, 0],
    );
    await deletes.deleteMemory(node.node_id, "user_request");
    expect(JSON.stringify(await eventStore.query({ motebit_id: MOTEBIT_ID }))).not.toContain(
      SECRET,
    );
  });
});
