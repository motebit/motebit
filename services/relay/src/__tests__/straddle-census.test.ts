/**
 * #923 PR 3a-0 — the straddle census's guards (design rev 7.1 §4.6). The
 * predicate itself is cell 7 (`executor-is-priced-worker.test.ts`).
 *
 * Every guard fails the run with exit 1 and NOTHING on stdout: the census
 * never prints a count it did not compute. Mutants M63 (the open, the table
 * assertion) are in `scripts/tampers/executor-priced-worker-3a-0.ts`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMotebitDatabase } from "@motebit/persistence";
import { rowToEntry, straddleCensusMain, type StraddleCensus } from "../straddle-census.js";
import { TaskQueue } from "../task-queue.js";
import {
  COUNTED,
  NOT_COUNTED,
  entry,
  DIST_CENSUS,
  loadReadOnlyOpen,
  seededRelayDbFile,
  tempDir,
} from "./straddle-census.fixtures.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
function dir(prefix: string): string {
  const t = tempDir(prefix);
  cleanups.push(t.cleanup);
  return t.dir;
}

/** Run the census in-process with the real read-only open. */
async function census(
  dbPath: string | undefined,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const open = await loadReadOnlyOpen();
  const out: string[] = [];
  const err: string[] = [];
  const code = straddleCensusMain({
    env: { MOTEBIT_DB_PATH: dbPath },
    open,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out, err };
}

/** The bytes and mtime of every file in `d` (a database and any -wal/-shm beside it). */
function snapshot(d: string): Record<string, { bytes: string; mtimeMs: number }> {
  const s: Record<string, { bytes: string; mtimeMs: number }> = {};
  for (const f of readdirSync(d).sort()) {
    const p = join(d, f);
    s[f] = { bytes: readFileSync(p).toString("base64"), mtimeMs: statSync(p).mtimeMs };
  }
  return s;
}

describe("#923 PR 3a-0: the straddle census's guards", () => {
  it("a successful run prints exactly { db_path, total_rows, blocking_count, blocking: [{ task_id, state }] }", async () => {
    const path = join(dir("shape"), "relay.db");
    await seededRelayDbFile(path);
    const r = await census(path);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const parsed = JSON.parse(r.out[0]!) as StraddleCensus;
    expect(Object.keys(parsed)).toEqual(["db_path", "total_rows", "blocking_count", "blocking"]);
    expect(parsed.db_path).toBe(path);
    expect(parsed.total_rows).toBe(COUNTED.length + NOT_COUNTED.length);
    expect(parsed.blocking_count).toBe(parsed.blocking.length);
    for (const b of parsed.blocking) expect(Object.keys(b)).toEqual(["task_id", "state"]);
  });

  it("an empty queue is a COMPUTED zero: total_rows 0, blocking_count 0", async () => {
    const path = join(dir("empty"), "relay.db");
    await seededRelayDbFile(path, false);
    const r = await census(path);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out[0]!)).toEqual({
      db_path: path,
      total_rows: 0,
      blocking_count: 0,
      blocking: [],
    });
  });

  it("M63: a missing database exits non-zero, prints no count, and creates no file", async () => {
    const d = dir("missing");
    const path = join(d, "motebit.db");
    const r = await census(path);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err.join("\n")).toMatch(/cannot open .* read-only/);
    expect(existsSync(path), "the census created the database it was pointed at").toBe(false);
    expect(readdirSync(d)).toEqual([]);
  });

  it("MOTEBIT_DB_PATH unset, empty or :memory: exits non-zero with no count", async () => {
    for (const p of [undefined, "", ":memory:"]) {
      const r = await census(p);
      expect(r.code, String(p)).toBe(1);
      expect(r.out, String(p)).toEqual([]);
      expect(r.err.join("\n"), String(p)).toMatch(/MOTEBIT_DB_PATH is/);
    }
  });

  it("M63: a database without relay_task_queue exits non-zero, naming the guard", async () => {
    // A motebit database that is not the relay's (an agent's own motebit.db).
    const path = join(dir("notrelay"), "motebit.db");
    createMotebitDatabase(path).close();
    const r = await census(path);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err.join("\n")).toMatch(
      /has no relay_task_queue table: it is not the relay's database/,
    );
  });

  for (const missing of ["relay_settlements", "relay_federation_settlements"]) {
    it(`a database without ${missing} exits non-zero with no count, even with only free entries queued`, async () => {
      const path = join(dir("nosettle"), "relay.db");
      await seededRelayDbFile(path, false);
      const moteDb = createMotebitDatabase(path);
      // Free entries only: the settlement lookup would never run for them.
      const q = new TaskQueue(moteDb.db);
      q.set("f1-free", entry("f1-free", { price_snapshot: 0 }));
      q.set("f2-free-p2p", entry("f2-free-p2p", { price_snapshot: 0, settlement_mode: "p2p" }));
      moteDb.db.exec(`DROP TABLE ${missing}`);
      moteDb.close();
      const r = await census(path);
      expect(r.code).toBe(1);
      expect(r.out).toEqual([]);
      expect(r.err.join("\n")).toContain(`has no ${missing} table`);
    });
  }

  it("a settlement lookup that fails (a settlement table without receipt_signature) exits non-zero; it is never read as settled", async () => {
    const path = join(dir("badsettle"), "relay.db");
    await seededRelayDbFile(path);
    const moteDb = createMotebitDatabase(path);
    moteDb.db.exec("DROP TABLE relay_federation_settlements");
    moteDb.db.exec(
      "CREATE TABLE relay_federation_settlements (task_id TEXT NOT NULL, receipt_hash TEXT NOT NULL)",
    );
    moteDb.close();
    const r = await census(path);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err.join("\n")).toMatch(/receipt_signature/);
  });

  for (const [label, field, json] of [
    ['price_snapshot: "abc"', "price_snapshot", "'\"abc\"'"],
    ["expired_unclaimed: false", "expired_unclaimed", "'false'"],
  ] as const) {
    it(`a predicate field of the wrong type (${label}) exits non-zero with no count, naming the row`, async () => {
      const path = join(dir("badfield"), "relay.db");
      await seededRelayDbFile(path);
      const db = createMotebitDatabase(path).db;
      db.prepare(
        `UPDATE relay_task_queue SET task_json = json_set(task_json, '$.${field}', json(${json}))
         WHERE task_id = 'c1-pending'`,
      ).run();
      db.close();
      const r = await census(path);
      expect(r.code).toBe(1);
      expect(r.out).toEqual([]);
      const err = r.err.join("\n");
      expect(err).toMatch(/1 relay_task_queue row\(s\) carry a predicate field of the wrong type/);
      expect(err).toContain(`c1-pending (${field}:`);
    });
  }

  it("an unparseable task_json row exits non-zero with no count, naming the row", async () => {
    const path = join(dir("unparseable"), "relay.db");
    await seededRelayDbFile(path);
    // Valid JSON the deserializer cannot read (`task` absent), and a row that is not JSON.
    const db = createMotebitDatabase(path).db;
    db.prepare("UPDATE relay_task_queue SET task_json = '{}' WHERE task_id = 'n4-free'").run();
    db.exec("DROP TRIGGER IF EXISTS relay_task_queue_answer_update_guard");
    db.exec("DROP TRIGGER IF EXISTS relay_task_queue_settled_frozen_guard");
    db.prepare(
      "UPDATE relay_task_queue SET task_json = 'not json' WHERE task_id = 'c1-pending'",
    ).run();
    db.close();
    const r = await census(path);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    const err = r.err.join("\n");
    expect(err).toMatch(/2 relay_task_queue row\(s\) did not parse/);
    expect(err).toContain("c1-pending");
    expect(err).toContain("n4-free");
  });

  it("the census never writes: SQLite refuses a write on its handle, the database file's bytes and mtime are unchanged, and the WAL stays empty", async () => {
    const d = dir("readonly");
    const path = join(d, "relay.db");
    await seededRelayDbFile(path);
    const before = snapshot(d);

    // The open the census uses: SQLite itself refuses a write on it.
    const open = await loadReadOnlyOpen();
    const handle = open(path);
    let refused: unknown;
    try {
      handle.prepare("CREATE TABLE straddle_write_probe (a INTEGER)").run();
    } catch (err) {
      refused = err;
    } finally {
      handle.close();
    }
    expect((refused as { code?: string } | undefined)?.code).toBe("SQLITE_READONLY");

    const r = await census(path);
    expect(r.code).toBe(0);
    const after = snapshot(d);
    // The database file: byte for byte, and its mtime, unchanged.
    expect(after["relay.db"]).toEqual(before["relay.db"]);
    // A WAL-mode reader: when the closed database has no -wal/-shm beside it,
    // SQLite's reader creates the shared-memory index and an EMPTY write-ahead
    // log (in the running machine both already exist, the relay's own). No
    // other file appears, and the log holds nothing.
    for (const f of Object.keys(after)) {
      if (f in before) {
        expect(after[f], f).toEqual(before[f]);
        continue;
      }
      expect(["relay.db-shm", "relay.db-wal"], f).toContain(f);
      if (f === "relay.db-wal") expect(after[f]!.bytes, "the census wrote to the WAL").toBe("");
    }
  });

  it("the census reads entries with the relay's own deserializer (what TaskQueue.get returns)", async () => {
    const path = join(dir("deser"), "relay.db");
    await seededRelayDbFile(path);
    const moteDb = createMotebitDatabase(path);
    try {
      const queue = new TaskQueue(moteDb.db);
      const rows = moteDb.db
        .prepare("SELECT * FROM relay_task_queue ORDER BY task_id")
        .all() as Array<{ task_id: string } & Record<string, unknown>>;
      expect(rows).toHaveLength(COUNTED.length + NOT_COUNTED.length);
      for (const row of rows) expect(rowToEntry(row)).toEqual(queue.get(row.task_id));
    } finally {
      moteDb.close();
    }
  });

  it("the BUILT census (`node dist/scripts/straddle-census.js`, the image's command) counts cell 7's queue and refuses a missing database", async () => {
    if (!existsSync(DIST_CENSUS)) {
      throw new Error(
        `${DIST_CENSUS} is missing — this test runs the COMPILED census the image ships. Build first: pnpm --filter @motebit/relay build`,
      );
    }
    const d = dir("dist");
    const path = join(d, "relay.db");
    await seededRelayDbFile(path);
    const run = (dbPath: string) =>
      spawnSync(process.execPath, [DIST_CENSUS], {
        env: { PATH: process.env.PATH, MOTEBIT_DB_PATH: dbPath },
        encoding: "utf8",
      });
    const ok = run(path);
    expect(ok.stderr).toBe("");
    expect(ok.status).toBe(0);
    const parsed = JSON.parse(ok.stdout) as StraddleCensus;
    expect(parsed.blocking).toEqual([...COUNTED]);

    const missing = run(join(d, "absent.db"));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe("");
    expect(existsSync(join(d, "absent.db"))).toBe(false);
  });
});
