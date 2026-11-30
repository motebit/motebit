/**
 * Local memory redaction on the Tauri event store, over the same SQL the
 * Rust backend runs, on a real SQLite FILE: a signed delete leaves no
 * content of the node in the event log, and a replayed `memory_formed` for
 * the deleted node is stored redacted.
 */
import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TauriEventStore, type InvokeFn } from "../tauri-storage";
import { DESKTOP_MIGRATIONS, runDesktopMigrations } from "../tauri-migrations";
import { EventStore } from "@motebit/event-log";
import { InMemoryMemoryStorage, MemoryGraph } from "@motebit/memory-graph";
import { DeleteManager, InMemoryAuditLog } from "@motebit/privacy-layer";
import { EventType, SensitivityLevel } from "@motebit/sdk";
import type { EventLogEntry, MotebitId } from "@motebit/sdk";

const MOTEBIT_ID = "motebit-1";
const SECRET = "SECRET-DIAGNOSIS-XYZ";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

function fileInvoke(): InvokeFn {
  const dir = mkdtempSync(join(tmpdir(), "motebit-tauri-redaction-"));
  const db = new Database(join(dir, "motebit.db"));
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, motebit_id TEXT NOT NULL, device_id TEXT,
    event_type TEXT NOT NULL, payload TEXT NOT NULL, version_clock INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0
  )`);
  // The tombstone set, from the desktop migration that adds it.
  for (const sql of DESKTOP_MIGRATIONS.find((m) => m.version === 11)!.statements) db.exec(sql);
  return async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const stmt = db.prepare(args!.sql as string);
    const params = (args!.params as unknown[]) ?? [];
    if (cmd === "db_query") return stmt.all(...params) as T;
    if (cmd === "db_execute") return stmt.run(...params).changes as T;
    throw new Error(`Unknown command: ${cmd}`);
  };
}

describe("TauriEventStore local memory redaction (file-backed)", () => {
  it("a signed delete redacts the node's content from the event log; replay stays redacted", async () => {
    const eventStore = new EventStore(new TauriEventStore(fileInvoke()));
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
    const store = new TauriEventStore(fileInvoke());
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
  });

  it("an append whose INSERT lands after a concurrent delete is stored redacted (check and write are one statement)", async () => {
    const invoke = fileInvoke();
    // Hold every event INSERT until the delete has finished: an append that
    // looked the tombstone set up BEFORE the delete and wrote AFTER it is the
    // race the reviewer probed.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: InvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "db_execute" && String(args?.sql).includes("INSERT OR IGNORE INTO events")) {
        await gate;
      }
      return invoke<T>(cmd, args);
    };
    const store = new TauriEventStore(gated);
    const pending = store.append({
      event_id: "racing",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: SECRET },
      tombstoned: false,
    });
    // Let the append run everything it runs before its INSERT.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await store.redactMemoryContent(MOTEBIT_ID, "n1");
    release();
    await pending;
    const after = await store.query({ motebit_id: MOTEBIT_ID });
    expect(after.map((e) => e.event_id)).toEqual(["racing"]);
    expect(JSON.stringify(after)).not.toContain(SECRET);
  });

  it("on a file the CLI already migrated past the desktop's v11 (user_version 55, no tombstone table), a desktop boot can form and delete a memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "motebit-tauri-shared-"));
    const db = new Database(join(dir, "motebit.db"));
    cleanup.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    // The state main's persistence leaves: its schema and user_version 55,
    // no deleted_memory_nodes. Then the desktop's own boot: main.rs SCHEMA,
    // then its migration ladder (which skips v11: 55 >= 11).
    const rs = readFileSync(join(__dirname, "../../src-tauri/src/main.rs"), "utf8");
    const schema = rs.slice(rs.indexOf('const SCHEMA: &str = r#"') + 24, rs.indexOf('"#;'));
    db.exec(schema);
    // Persistence migration v1's column, which the CLI's ladder added.
    db.exec("ALTER TABLE events ADD COLUMN device_id TEXT");
    db.pragma("user_version = 55");
    const invoke: InvokeFn = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      const stmt = db.prepare(args!.sql as string);
      const params = (args!.params as unknown[]) ?? [];
      if (cmd === "db_query") return stmt.all(...params) as T;
      if (cmd === "db_execute") return stmt.run(...params).changes as T;
      throw new Error(`Unknown command: ${cmd}`);
    };
    const migrated = await runDesktopMigrations(invoke);
    expect(migrated.applied).toEqual([]);

    const eventStore = new EventStore(new TauriEventStore(invoke));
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
    const cert = await deletes.deleteMemory(node.node_id, "user_request");
    expect(cert.kind).toBe("mutable_pruning");
    expect(JSON.stringify(await eventStore.query({ motebit_id: MOTEBIT_ID }))).not.toContain(
      SECRET,
    );
  });

  it("a failed table ensure is not cached: the next use retries and succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "motebit-tauri-busy-"));
    const db = new Database(join(dir, "motebit.db"));
    cleanup.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    db.exec(`CREATE TABLE events (
      event_id TEXT PRIMARY KEY, motebit_id TEXT NOT NULL, device_id TEXT,
      event_type TEXT NOT NULL, payload TEXT NOT NULL, version_clock INTEGER NOT NULL,
      timestamp INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0
    )`);
    // No tombstone migration; the first CREATE TABLE attempt fails as busy.
    let ddlAttempts = 0;
    const invoke: InvokeFn = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      const sql = args!.sql as string;
      if (sql.includes("CREATE TABLE IF NOT EXISTS deleted_memory_nodes") && ddlAttempts++ === 0) {
        throw new Error("SQLITE_BUSY: database is locked");
      }
      const stmt = db.prepare(sql);
      const params = (args!.params as unknown[]) ?? [];
      if (cmd === "db_query") return stmt.all(...params) as T;
      return stmt.run(...params).changes as T;
    };
    const store = new TauriEventStore(invoke);
    const formed = (id: string): EventLogEntry => ({
      event_id: id,
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: id, content: "x" },
      tombstoned: false,
    });
    // The first use sees the construction-time attempt fail.
    await expect(store.append(formed("a"))).rejects.toThrow(/SQLITE_BUSY/);
    // The next use retries the ensure, and it succeeds.
    await store.append(formed("b"));
    expect(await store.redactMemoryContent(MOTEBIT_ID, "b")).toBe(1);
    expect(ddlAttempts).toBe(2);
  });

  it("deleting n1 does not redact n10", async () => {
    const store = new TauriEventStore(fileInvoke());
    await store.redactMemoryContent(MOTEBIT_ID, "n1");
    await store.append({
      event_id: "n10",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n10", content: "keep me" },
      tombstoned: false,
    });
    expect(JSON.stringify(await store.query({ motebit_id: MOTEBIT_ID }))).toContain("keep me");
  });
});
