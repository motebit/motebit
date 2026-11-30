import type { DatabaseDriver, PreparedStatement, RunResult } from "./driver.js";
import type { SqlJsDatabase } from "sql.js";
import { DatabaseOpenError } from "./database-open-error.js";

/**
 * SqlJsDriver — pure WASM SQLite driver using sql.js. IN-MEMORY ONLY.
 *
 * Implements the DatabaseDriver interface so all persistence adapters
 * work identically whether backed by better-sqlite3 or sql.js.
 *
 * Why in-memory only: sql.js cannot read a `-wal` file, and the only way it
 * can persist is to write the whole database back over the file. On a
 * database another process uses in WAL mode (the CLI and the desktop share
 * `motebit.db`), that rewrite destroys every transaction committed to the
 * WAL, and any written after sql.js read the file. So this driver refuses
 * any path but `:memory:` and has no file I/O at all.
 *
 * Key differences from better-sqlite3 that this driver bridges:
 * - sql.js statements are stateful cursors, not reusable — we create
 *   a fresh statement per run/all/get call.
 * - WAL mode is a no-op.
 * - `pragma("user_version")` returns `[{ user_version: N }]` to match
 *   the better-sqlite3 format.
 */
export class SqlJsDriver implements DatabaseDriver {
  readonly driverName = "sql.js";

  private db: SqlJsDatabase;
  /**
   * Nested-transaction counter. sql.js has no native `db.transaction()`
   * helper, so we issue `BEGIN` on the outermost entry and `SAVEPOINT s_N`
   * for each subsequent nested call — matching better-sqlite3's shape.
   */
  private txnDepth = 0;

  private constructor(db: SqlJsDatabase) {
    this.db = db;
  }

  /**
   * Open an in-memory sql.js database.
   *
   * @param dbPath - Must be `:memory:`. Any other path is refused with a
   *   `DatabaseOpenError` (kind `open_failed`): there is never a sql.js
   *   driver that can write a database file.
   */
  static async open(dbPath: string): Promise<SqlJsDriver> {
    if (dbPath !== ":memory:") {
      throw new DatabaseOpenError(
        "open_failed",
        dbPath,
        new Error(
          "the sql.js driver is in-memory only: it cannot read a -wal and would overwrite the whole file",
        ),
      );
    }
    const initSqlJs = (await import("sql.js")).default;
    const SQL = await initSqlJs();
    return new SqlJsDriver(new SQL.Database());
  }

  exec(sql: string): void {
    this.db.run(sql);
  }

  prepare(sql: string): PreparedStatement {
    return new SqlJsPreparedStatement(this.db, sql);
  }

  pragma(sql: string): unknown {
    // Parse common pragma patterns
    const trimmed = sql.trim();

    // journal_mode = WAL → no-op for sql.js (in-memory engine)
    if (/^journal_mode\s*=/i.test(trimmed)) {
      return undefined;
    }

    // foreign_keys = ON/OFF → execute directly
    if (/^foreign_keys\s*=/i.test(trimmed)) {
      this.db.run(`PRAGMA ${trimmed}`);
      return undefined;
    }

    // user_version = N → set pragma
    const setUserVersion = trimmed.match(/^user_version\s*=\s*(\d+)$/i);
    if (setUserVersion) {
      this.db.run(`PRAGMA user_version = ${setUserVersion[1]}`);
      return undefined;
    }

    // user_version (get) → return [{user_version: N}] to match better-sqlite3
    if (/^user_version$/i.test(trimmed)) {
      const result = this.db.exec("PRAGMA user_version");
      const value =
        result.length > 0 && result[0]!.values.length > 0
          ? (result[0]!.values[0]![0] as number)
          : 0;
      return [{ user_version: value }];
    }

    // Generic pragma — execute and return raw result
    const result = this.db.exec(`PRAGMA ${trimmed}`);
    if (result.length === 0) return undefined;
    const cols = result[0]!.columns;
    return result[0]!.values.map((row) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        obj[cols[i]!] = row[i];
      }
      return obj;
    });
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    // Outer call issues BEGIN; nested calls use named savepoints so a
    // throw in an inner call can roll back to its own boundary without
    // aborting the outer. Matches better-sqlite3's composition shape.
    const depth = this.txnDepth;
    this.txnDepth = depth + 1;
    const useSavepoint = depth > 0;
    const label = useSavepoint ? `motebit_sp_${depth}` : null;

    if (useSavepoint) {
      this.db.run(`SAVEPOINT ${label!}`);
    } else {
      this.db.run("BEGIN");
    }

    try {
      const result = fn();
      if (useSavepoint) {
        this.db.run(`RELEASE ${label!}`);
      } else {
        this.db.run("COMMIT");
      }
      return result;
    } catch (err) {
      if (useSavepoint) {
        // Roll back just this savepoint, then release it to clear state.
        this.db.run(`ROLLBACK TO ${label!}`);
        this.db.run(`RELEASE ${label!}`);
      } else {
        this.db.run("ROLLBACK");
      }
      throw err;
    } finally {
      this.txnDepth = depth;
    }
  }
}

/**
 * Wraps sql.js's stateful cursor API to match better-sqlite3's
 * `stmt.run()` / `stmt.all()` / `stmt.get()` interface.
 *
 * Each call creates a fresh sql.js statement to avoid cursor state issues.
 */
class SqlJsPreparedStatement implements PreparedStatement {
  constructor(
    private db: SqlJsDatabase,
    private sql: string,
  ) {}

  run(...params: unknown[]): RunResult {
    const flatParams = flattenParams(params);
    this.db.run(this.sql, flatParams);
    return { changes: this.db.getRowsModified() };
  }

  all(...params: unknown[]): unknown[] {
    const flatParams = flattenParams(params);
    const stmt = this.db.prepare(this.sql);
    try {
      stmt.bind(flatParams);
      const rows: Record<string, unknown>[] = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  get(...params: unknown[]): unknown {
    const flatParams = flattenParams(params);
    const stmt = this.db.prepare(this.sql);
    try {
      stmt.bind(flatParams);
      if (stmt.step()) {
        return stmt.getAsObject();
      }
      return undefined;
    } finally {
      stmt.free();
    }
  }
}

/**
 * Flatten variadic params into a single array.
 * better-sqlite3 calls look like `stmt.run(a, b, c)` (spread args),
 * so we receive `[a, b, c]`. Pass them through as-is for sql.js bind().
 * Returns undefined (no params) when the array is empty.
 */
function flattenParams(params: unknown[]): unknown[] | undefined {
  if (params.length === 0) return undefined;
  return params;
}
