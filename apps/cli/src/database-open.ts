/**
 * How the CLI reports a database it refused to open.
 *
 * `@motebit/persistence` fails closed: a file-backed `motebit.db` that cannot
 * be opened safely is a typed `DatabaseOpenError` (native driver unavailable,
 * open failed, or schema failed), never a silent fallback to a driver that
 * would rewrite the shared file. Every CLI command that opens the database
 * lets that error reach `main()`'s handler, which prints the error's own
 * message (cause + recovery) without a stack and exits non-zero; `motebit
 * doctor` reports it as a failing check. Neither continues on a partial view.
 */
import * as fs from "node:fs";
import {
  DatabaseOpenError,
  openMotebitDatabase,
  sqliteBackupCommand,
  sqliteRunCommand,
} from "@motebit/persistence";

/** The one-line-per-paragraph text for a refused open, or null for any other error. */
export function databaseOpenFailureText(err: unknown): string | null {
  if (!(err instanceof DatabaseOpenError)) return null;
  return `Error: ${err.message}`;
}

export interface DatabaseCheck {
  name: "Database";
  ok: boolean;
  info?: boolean;
  detail: string;
  remedy?: string;
}

/**
 * Doctor's check of the REAL database: open it the way every command does,
 * then close it. A refused open fails the check with the typed error's
 * message (which names the cause and the recovery).
 */
export async function checkDatabase(dbPath: string): Promise<DatabaseCheck> {
  if (!fs.existsSync(dbPath)) {
    return { name: "Database", ok: true, info: true, detail: `${dbPath} (not created yet)` };
  }
  try {
    const db = await openMotebitDatabase(dbPath);
    const driver = db.db.driverName;
    db.close();
    return { name: "Database", ok: true, detail: `${dbPath} (${driver})` };
  } catch (err: unknown) {
    if (err instanceof DatabaseOpenError) {
      return {
        name: "Database",
        ok: false,
        detail: `${err.kind}: ${err.message}`,
        ...(err.repair !== undefined
          ? {
              remedy: `stop every motebit process, back up (${sqliteBackupCommand(dbPath)}), then run: ${sqliteRunCommand(dbPath, err.repair)}`,
            }
          : {}),
      };
    }
    return {
      name: "Database",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
