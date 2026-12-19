/**
 * The straddle census's database open (#923 PR 3a-0, design §4.6): READ-ONLY,
 * and the file must already exist. A census must never create a database at a
 * wrong path and then report its empty queue as `blocking_count: 0`.
 *
 * Kept OUT of `src/`: the relay opens its own database only in index.ts
 * (freeze-money-chokepoint.test.ts scans `src/` for any other opener). This
 * connection is in a separate process and SQLite refuses it every write
 * (`SQLITE_READONLY`), so it cannot bypass the relay's guards.
 *
 * better-sqlite3 is the relay's direct dependency (relay rule 14); it is
 * loaded with `createRequire`, as `@motebit/persistence` loads it, because it
 * ships no type declarations.
 */
import { createRequire } from "node:module";
import type { DatabaseDriver, PreparedStatement } from "@motebit/persistence";

interface SqliteHandle {
  prepare(sql: string): PreparedStatement;
  close(): void;
}
type SqliteConstructor = new (
  path: string,
  options: { readonly: boolean; fileMustExist: boolean },
) => SqliteHandle;

const refuseWrite = (what: string): never => {
  throw new Error(`straddle census: ${what} refused, the census never writes`);
};

/** Open the relay database at `path` read-only; throws when it does not exist. */
export function openRelayDbReadOnly(path: string): DatabaseDriver {
  const Database = createRequire(import.meta.url)("better-sqlite3") as SqliteConstructor;
  const inner = new Database(path, { readonly: true, fileMustExist: true });
  return {
    driverName: "better-sqlite3 (read-only)",
    prepare: (sql) => inner.prepare(sql),
    exec: () => refuseWrite("exec"),
    pragma: () => refuseWrite("pragma"),
    transaction: () => refuseWrite("transaction"),
    close: () => inner.close(),
  };
}
