/** Result from a mutating SQL statement. */
export interface RunResult {
  changes: number;
}

/** A prepared SQL statement that can be executed with parameters. */
export interface PreparedStatement {
  run(...params: unknown[]): RunResult;
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

/**
 * Abstract database driver interface.
 *
 * Matches the API surface used across all persistence adapter classes:
 * `exec`, `prepare`, `pragma`, `close`, `transaction`. Implementations
 * include better-sqlite3 (native, sync) and sql.js (WASM, async open).
 */
export interface DatabaseDriver {
  readonly driverName: string;
  exec(sql: string): void;
  prepare(sql: string): PreparedStatement;
  pragma(sql: string): unknown;
  close(): void;
  /**
   * Run `fn` inside a transaction. On return, commit. On throw, roll back
   * and rethrow. Consumers of this driver MUST NOT call `exec("BEGIN")` /
   * `exec("COMMIT")` / `exec("ROLLBACK")` by hand — those strings leak
   * transaction state across stack frames and mis-interact with nested
   * calls. The primitive here is synchronous and composable: nested
   * `transaction()` calls use savepoints under better-sqlite3 and a
   * matching manual-savepoint polyfill under sql.js.
   *
   * NOT part of `AccountStore`. Cross-table atomicity at the ledger
   * interface belongs in compound methods (`debitAndEnqueuePending`),
   * not a generic `withTransaction` leak — see
   * `@motebit/virtual-accounts`'s CLAUDE.md. This primitive sits one
   * layer below, at the persistence boundary, so *services* can wrap
   * multi-statement writes without each reinventing BEGIN/COMMIT.
   */
  transaction<T>(fn: () => T): T;
}

/**
 * DatabaseOpenError — the one typed refusal `createMotebitDatabase`,
 * `openMotebitDatabase` and `SqlJsDriver.open` throw when a database cannot
 * be opened safely.
 *
 * Why a refusal and not a fallback: the sql.js (WASM) driver reads only the
 * main database file, ignoring the `-wal`, holds the whole database in
 * memory, and can persist only by writing the whole file back. `motebit.db`
 * is shared by every CLI process and the desktop, so a sql.js driver on a
 * file destroys what other processes committed — even when this process only
 * reads. A file path therefore never falls back; only `:memory:` may, and
 * only when the native driver cannot be loaded at all.
 *
 * Kinds, decided by the PHASE that failed (never by message text):
 *   - `native_unavailable` — the load probe failed: `require("better-sqlite3")`
 *     plus `new Database(":memory:")` (the addon loads lazily inside the
 *     constructor, better-sqlite3 lib/database.js). Shapes seen there:
 *     MODULE_NOT_FOUND (package absent), ERR_DLOPEN_FAILED (addon built for
 *     another Node ABI / arch, or corrupt), and bindings' "Could not locate
 *     the bindings file" Error with no code and a `tries` array (the native
 *     build never ran).
 *   - `open_failed` — the probe passed but opening or first reading the file
 *     failed: a TypeError with no code for a missing directory
 *     (lib/database.js), SqliteError SQLITE_CANTOPEN / SQLITE_NOTADB /
 *     SQLITE_READONLY, EACCES.
 *   - `schema_failed` — the file opened but the schema, a migration, or a
 *     store's prepared statement failed against it (SqliteError SQLITE_ERROR
 *     "no such column" / "has no column named"). The handle is closed before
 *     this is thrown.
 */

export type DatabaseOpenErrorKind = "native_unavailable" | "open_failed" | "schema_failed";

export interface DatabaseOpenErrorDetail {
  /**
   * An exact manual repair for a known shape, e.g. the S3 shape (a database
   * a desktop build created first: `events.device_id` missing). Never applied
   * automatically.
   */
  repair?: string;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The ABI the addon was built for, when Node's dlopen message names it. */
function builtForAbi(cause: unknown): string | null {
  const m = /NODE_MODULE_VERSION (\d+)\./.exec(describe(cause));
  return m ? m[1]! : null;
}

/** POSIX shell single-quoting: safe for any path, including one with a `'`. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A sqlite3 shell dot-command argument: double-quoted, `\` and `"` escaped. */
function dotArg(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `sqlite3 <path> ".backup <path>.bak"`, quoted for the shell and for sqlite3. */
export function sqliteBackupCommand(path: string): string {
  return `sqlite3 ${shellQuote(path)} ${shellQuote(`.backup ${dotArg(`${path}.bak`)}`)}`;
}

/** `sqlite3 <path> <sql>`, quoted for the shell. */
export function sqliteRunCommand(path: string, sql: string): string {
  return `sqlite3 ${shellQuote(path)} ${shellQuote(sql)}`;
}

function messageFor(
  kind: DatabaseOpenErrorKind,
  path: string,
  cause: unknown,
  detail: DatabaseOpenErrorDetail,
): string {
  const why = describe(cause).split("\n")[0]!;
  switch (kind) {
    case "native_unavailable": {
      const built = builtForAbi(cause);
      const abi =
        built !== null
          ? ` Its native binary was built for Node ABI ${built}; this Node is ${process.version} (ABI ${process.versions.modules}).`
          : ` This Node is ${process.version} (ABI ${process.versions.modules}).`;
      return (
        `Cannot open the database at ${path}: the native SQLite driver (better-sqlite3) could not be loaded (${why}).${abi} ` +
        "motebit will not fall back to the sql.js driver for a database file: it rewrites the whole file and discards data other motebit processes committed. " +
        "To fix: run `npm rebuild -g motebit`, or reinstall motebit, or switch back to the Node major it was installed under."
      );
    }
    case "open_failed":
      return (
        `Cannot open the database at ${path}: ${why}. ` +
        "Check that the path exists, is a SQLite database file, and is readable and writable by this user, then retry."
      );
    case "schema_failed": {
      const head =
        `The database at ${path} opened, but its schema could not be prepared: ${why}. ` +
        "motebit stopped instead of continuing on a partial view of your data; the database was closed and nothing else was opened on it. ";
      if (detail.repair !== undefined) {
        return (
          head +
          "This is the shape a desktop build leaves when it created the file first. With every motebit process stopped, back up first " +
          `(\`${sqliteBackupCommand(path)}\`), then run \`${sqliteRunCommand(path, detail.repair)}\` and retry.`
        );
      }
      return (
        head +
        "Another motebit build (for example a desktop build) may have created or migrated this file differently. " +
        `Keep the file, back it up (\`${sqliteBackupCommand(path)}\`), run \`motebit doctor\`, and report the error above.`
      );
    }
  }
}

export class DatabaseOpenError extends Error {
  override readonly name = "DatabaseOpenError";
  readonly kind: DatabaseOpenErrorKind;
  readonly path: string;
  override readonly cause: unknown;
  readonly repair: string | undefined;

  constructor(
    kind: DatabaseOpenErrorKind,
    path: string,
    cause: unknown,
    detail: DatabaseOpenErrorDetail = {},
  ) {
    super(messageFor(kind, path, cause, detail), { cause });
    this.kind = kind;
    this.path = path;
    this.cause = cause;
    this.repair = detail.repair;
  }
}
