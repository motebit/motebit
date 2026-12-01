/**
 * Shared-database integrity, increment 0: opening a database FAILS CLOSED.
 *
 * `motebit.db` is shared (CLI processes + desktop, WAL mode). The old
 * `openMotebitDatabase` fell back to sql.js on ANY error; sql.js reads only
 * the main file and ~1 s later writes the whole file back, destroying what
 * other connections committed (review probes p3/p6/pA). These tests run on
 * real files under a temp dir, with a second live connection standing in for
 * the desktop, and a checkpoint between the moment the old code read the
 * file and its flush — without that checkpoint the WAL would still overlay
 * the rewritten file and "rows survive" would pass on the old code.
 *
 * Imports are only names that exist on the old code too, and the error is
 * checked by shape, so this file runs against main's behaviour unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { createMotebitDatabase, openMotebitDatabase, type MotebitDatabase } from "../index.js";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Real = require("better-sqlite3") as typeof import("better-sqlite3");
type Handle = InstanceType<typeof Real>;

const N = 30;

interface OpenErrorShape {
  name: string;
  kind: string;
  path: string;
  message: string;
  cause: unknown;
  repair?: string;
}

type Opened = { db: MotebitDatabase; err?: undefined } | { db?: undefined; err: OpenErrorShape };

/** The open call the loader seam reaches (an extra arg is ignored by the old signature). */
const open = openMotebitDatabase as (
  p: string,
  o?: { loadBetterSqlite3?: () => unknown },
) => Promise<MotebitDatabase>;

async function tryOpen(p: string, loadBetterSqlite3?: () => unknown): Promise<Opened> {
  return open(p, loadBetterSqlite3 ? { loadBetterSqlite3 } : undefined).then(
    (db) => ({ db }),
    (err: unknown) => ({ err: err as OpenErrorShape }),
  );
}

function insertEvents(db: Handle, tag: string, n: number): void {
  const stmt = db.prepare(
    "INSERT INTO events (event_id, motebit_id, event_type, payload, version_clock, timestamp) VALUES (?, 'me', 'memory_formed', ?, ?, 1)",
  );
  for (let i = 0; i < n; i++) stmt.run(`${tag}-${i}`, "x".repeat(1500), i);
}

function countEvents(p: string): number {
  const reader = new Real(p, { readonly: true });
  try {
    return (reader.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;
  } finally {
    reader.close();
  }
}

/** A loader whose require fails exactly as Node's does when the package is absent. */
const missingModule = (): unknown => require("better-sqlite3-not-installed-motebit-test");

let dir: string;
let dbPath: string;
let desk: Handle | null = null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "motebit-db-open-"));
  dbPath = path.join(dir, "motebit.db");
});

afterEach(() => {
  desk?.close();
  desk = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The production schema, then a live WAL writer (the desktop) with N rows not yet checkpointed. */
function sharedFileWithWalRows(opts: { s3: boolean }): Handle {
  createMotebitDatabase(dbPath).close();
  if (opts.s3) {
    // S3: a desktop build created the file first, so the shared user_version
    // made the CLI skip the migration that adds events.device_id.
    const setup = new Real(dbPath);
    setup.exec("ALTER TABLE events DROP COLUMN device_id");
    setup.close();
  }
  const d = new Real(dbPath);
  d.pragma("journal_mode = WAL");
  d.pragma("wal_autocheckpoint = 0");
  insertEvents(d, "pre", N);
  expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
  return d;
}

/** The desktop keeps writing and checkpoints; then nothing may rewrite the file. */
async function expectNoRewrite(d: Handle, opened: Opened): Promise<void> {
  insertEvents(d, "post", N);
  d.pragma("wal_checkpoint(TRUNCATE)");
  const bytes = fs.readFileSync(dbPath);
  await new Promise((r) => setTimeout(r, 1600)); // past the old 1 s flush
  opened.db?.close();
  expect(fs.readFileSync(dbPath).equals(bytes)).toBe(true);
  expect(countEvents(dbPath)).toBe(2 * N);
}

describe("T9: a refused open never rewrites the shared file", () => {
  it("a schema failure (S3: events.device_id missing) refuses with schema_failed and the committed rows survive", async () => {
    desk = sharedFileWithWalRows({ s3: true });
    const opened = await tryOpen(dbPath);
    await expectNoRewrite(desk, opened);

    expect(opened.db).toBeUndefined();
    expect(opened.err?.name).toBe("DatabaseOpenError");
    expect(opened.err?.kind).toBe("schema_failed");
    expect(opened.err?.path).toBe(dbPath);
    expect(String((opened.err?.cause as Error).message)).toMatch(/device_id/);
    expect(opened.err?.repair).toBe("ALTER TABLE events ADD COLUMN device_id TEXT");
    expect(opened.err?.message).toContain("ALTER TABLE events ADD COLUMN device_id TEXT");
    expect(opened.err?.message).toContain(".backup");
  });

  it("a module-load failure on a file path refuses with native_unavailable and the committed rows survive", async () => {
    desk = sharedFileWithWalRows({ s3: false });
    const opened = await tryOpen(dbPath, missingModule);
    await expectNoRewrite(desk, opened);

    expect(opened.db).toBeUndefined();
    expect(opened.err?.name).toBe("DatabaseOpenError");
    expect(opened.err?.kind).toBe("native_unavailable");
    expect((opened.err?.cause as { code?: string }).code).toBe("MODULE_NOT_FOUND");
    expect(opened.err?.message).toContain("npm rebuild -g motebit");
  });
});

describe("load-phase classification", () => {
  it("an addon that fails to dlopen (ERR_DLOPEN_FAILED, the ABI-mismatch shape) refuses a file path and creates nothing", async () => {
    const garbage = path.join(dir, "garbage.node");
    fs.writeFileSync(garbage, "not a native module");
    const loader = (): unknown =>
      function Database(p: string) {
        return new Real(p, { nativeBinding: garbage });
      };
    const opened = await tryOpen(dbPath, loader);
    expect(opened.err?.kind).toBe("native_unavailable");
    expect((opened.err?.cause as { code?: string }).code).toBe("ERR_DLOPEN_FAILED");
    expect(opened.err?.message).toContain(`ABI ${process.versions.modules}`);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("bindings' 'Could not locate the bindings file' (no code, a tries array) is a load failure", async () => {
    const bindingsRequire = createRequire(require.resolve("better-sqlite3"));
    const loader = (): unknown => {
      (bindingsRequire("bindings") as (o: object) => unknown)({
        bindings: "motebit-missing.node",
        module_root: dir,
      });
      return Real;
    };
    const opened = await tryOpen(dbPath, loader);
    expect(opened.err?.kind).toBe("native_unavailable");
    expect(Array.isArray((opened.err?.cause as { tries?: unknown }).tries)).toBe(true);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("names the ABI the binary was built for when Node's message carries it", async () => {
    const abiError = Object.assign(
      new Error(
        "The module 'better_sqlite3.node'\nwas compiled against a different Node.js version using\nNODE_MODULE_VERSION 127. This version of Node.js requires\nNODE_MODULE_VERSION 137.",
      ),
      { code: "ERR_DLOPEN_FAILED" },
    );
    const opened = await tryOpen(dbPath, () => {
      throw abiError;
    });
    expect(opened.err?.kind).toBe("native_unavailable");
    expect(opened.err?.message).toContain("built for Node ABI 127");
    expect(opened.err?.message).toContain(`(ABI ${process.versions.modules})`);
  });

  it(":memory: still falls back to sql.js when better-sqlite3 cannot be loaded", async () => {
    const opened = await tryOpen(":memory:", missingModule);
    expect(opened.err).toBeUndefined();
    expect(opened.db?.db.driverName).toBe("sql.js");
    opened.db?.close();
  });

  it("an SQLite error opening the file (SQLITE_CANTOPEN on a directory) is open_failed, never a load failure", async () => {
    const opened = await tryOpen(dir);
    expect(opened.err?.kind).toBe("open_failed");
    expect((opened.err?.cause as { code?: string }).code).toBe("SQLITE_CANTOPEN");
  });

  it("an SQLite error on :memory: after the load probe never falls back to sql.js", async () => {
    // A loader whose probe passes but whose real open fails with an SQLite error.
    let calls = 0;
    const loader = (): unknown =>
      function Database(p: string) {
        calls++;
        if (calls > 1) {
          throw Object.assign(new Error("unable to open database file"), {
            name: "SqliteError",
            code: "SQLITE_CANTOPEN",
          });
        }
        return new Real(p);
      };
    const opened = await tryOpen(":memory:", loader);
    expect(opened.db).toBeUndefined();
    expect(opened.err?.kind).toBe("open_failed");
  });

  it("a missing directory (TypeError, no code) is open_failed", async () => {
    const opened = await tryOpen(path.join(dir, "nope", "motebit.db"));
    expect(opened.err?.kind).toBe("open_failed");
    expect(opened.err?.cause).toBeInstanceOf(TypeError);
  });

  it("a file that is not a database (SQLITE_NOTADB) is open_failed and left untouched", async () => {
    fs.writeFileSync(dbPath, "x".repeat(4096));
    const before = fs.readFileSync(dbPath);
    const opened = await tryOpen(dbPath);
    expect(opened.err?.kind).toBe("open_failed");
    expect((opened.err?.cause as { code?: string }).code).toBe("SQLITE_NOTADB");
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });
});

describe("a refused open closes every better-sqlite3 handle it made", () => {
  function recordingLoader(handles: Handle[]): () => unknown {
    return () =>
      function Database(p: string) {
        const h = new Real(p);
        handles.push(h);
        return h;
      };
  }

  it("on a schema failure (S3) the file handle is closed", async () => {
    desk = sharedFileWithWalRows({ s3: true });
    const handles: Handle[] = [];
    const opened = await tryOpen(dbPath, recordingLoader(handles));
    expect(opened.err?.kind).toBe("schema_failed");
    expect(handles.length).toBe(2); // the :memory: load probe, then the file
    expect(handles.map((h) => h.open)).toEqual([false, false]);
  });

  it("on SQLITE_NOTADB the file handle is closed", async () => {
    fs.writeFileSync(dbPath, "x".repeat(4096));
    const handles: Handle[] = [];
    const opened = await tryOpen(dbPath, recordingLoader(handles));
    expect(opened.err?.kind).toBe("open_failed");
    expect(handles.map((h) => h.open)).toEqual([false, false]);
  });

  it("the sync factory closes the handle too", () => {
    desk = sharedFileWithWalRows({ s3: true });
    const handles: Handle[] = [];
    const create = createMotebitDatabase as (
      p: string,
      o: { loadBetterSqlite3: () => unknown },
    ) => MotebitDatabase;
    expect(() => create(dbPath, { loadBetterSqlite3: recordingLoader(handles) })).toThrow(
      /schema could not be prepared/,
    );
    expect(handles.map((h) => h.open)).toEqual([false, false]);
  });
});

// The recovery commands in the message are copy-pasted into a shell: they
// must survive a path with spaces, quotes and backslashes.
const HAS_SQLITE3 = spawnSync("sqlite3", ["-version"]).status === 0;

describe("the S3 recovery commands are quoted for the shell", () => {
  it.skipIf(!HAS_SQLITE3)(
    "backup and repair run verbatim on a path with ' \" \\ and spaces, and the database then opens",
    async () => {
      const hostileDir = path.join(dir, `it's a "dir" \\ here`);
      fs.mkdirSync(hostileDir);
      const p = path.join(hostileDir, "motebit.db");
      createMotebitDatabase(p).close();
      const setup = new Real(p);
      setup.exec("ALTER TABLE events DROP COLUMN device_id");
      setup.close();

      const opened = await tryOpen(p);
      expect(opened.err?.kind).toBe("schema_failed");
      const msg = opened.err!.message;
      const cmds = [...msg.matchAll(/`(sqlite3 [^`]+)`/g)].map((m) => m[1]!);
      expect(cmds).toHaveLength(2);
      for (const cmd of cmds) {
        const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
      }
      expect(fs.existsSync(`${p}.bak`)).toBe(true);
      const repaired = await tryOpen(p);
      expect(repaired.err).toBeUndefined();
      repaired.db?.close();
    },
  );
});
