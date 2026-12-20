/**
 * The #923 straddle census (design rev 7.1 §4.6, PR 3a-0): how many queue
 * entries would block PR 3a's deploy, read from the relay's database.
 *
 * Run inside the running machine as `node dist/scripts/straddle-census.js`
 * (source `scripts/straddle-census.ts`, which opens the database READ-ONLY
 * with `fileMustExist` and hands the handle here). This module never opens a
 * database (the relay opens its own only in index.ts) and never writes one.
 *
 * Its guards, each failing the run (exit 1, nothing on stdout) rather than
 * printing a count it did not compute:
 *   - the database path is resolved exactly as the relay resolves it
 *     (`MOTEBIT_DB_PATH`, read through `relayEnv`); unset, empty or
 *     `:memory:` (where the relay would run with no file) is refused;
 *   - the open itself (the caller's: read-only, the file must exist);
 *   - `relay_task_queue` and BOTH settlement tables (`SETTLEMENT_TABLES`:
 *     `relay_settlements`, `relay_federation_settlements`) must exist, checked
 *     up front: the settlement lookup runs only for a candidate row, so a
 *     missing table must not depend on one being queued;
 *   - every row is parsed by the relay's OWN queue deserializer
 *     (`TaskQueue`'s `rowToEntry`), so the census and the queue cannot drift;
 *     any row that does not parse, or whose predicate fields have the wrong
 *     type (`malformedPredicateField`), fails the run, naming its task id;
 *   - the settlement lookup is the relay's own (`settlementRowsFor`); an error
 *     from it fails the run (it is never read as "settled").
 *
 * Output (stdout, one JSON line):
 * `{ db_path, total_rows, blocking_count, blocking: [{ task_id, state }] }`.
 */
import type { DatabaseDriver } from "@motebit/persistence";
import type { TaskQueueEntry } from "./tasks.js";
import { SETTLEMENT_TABLES, TaskQueue } from "./task-queue.js";
import { settlementRowsFor } from "./task-answer.js";
import {
  blocksStraddle,
  malformedPredicateField,
  straddleStateOf,
  type StraddleState,
} from "./straddle-predicate.js";

export interface StraddleCensus {
  db_path: string;
  total_rows: number;
  blocking_count: number;
  blocking: Array<{ task_id: string; state: StraddleState }>;
}

/** A census guard refused: the run fails and prints no count. */
export class StraddleCensusRefused extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StraddleCensusRefused";
  }
}

/** A whole `relay_task_queue` row (`SELECT *`, as `TaskQueue.get` reads it). */
type QueueRow = { task_id: string } & Record<string, unknown>;

/**
 * The relay's own queue deserializer. `rowToEntry` is TaskQueue's private
 * method; it reads only its argument (no `this`), so it is called off the
 * prototype instead of constructing a `TaskQueue`, whose constructor creates
 * the table and installs triggers (writes, and a missing table would be
 * silently created). `straddle-census.test.ts` pins that this is the same
 * reading `TaskQueue.get` returns.
 */
export const rowToEntry = (row: QueueRow): TaskQueueEntry =>
  (TaskQueue.prototype as unknown as { rowToEntry(r: QueueRow): TaskQueueEntry }).rowToEntry(row);

/** The database path, resolved as the relay resolves it (relay-config.ts `dbPath`). */
export function censusDbPath(env: { MOTEBIT_DB_PATH?: string }): string {
  const path = env.MOTEBIT_DB_PATH;
  if (path == null || path === "" || path === ":memory:") {
    throw new StraddleCensusRefused(
      `MOTEBIT_DB_PATH is ${path == null ? "unset" : JSON.stringify(path)}: the relay would run in memory, so there is no queue to census. Run inside the relay machine, where MOTEBIT_DB_PATH names the live database (the image sets /data/motebit.db).`,
    );
  }
  return path;
}

/** Count the blocking entries in an opened relay database. Reads only. */
export function takeStraddleCensus(db: DatabaseDriver, dbPath: string): StraddleCensus {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
  if (!hasTable("relay_task_queue")) {
    throw new StraddleCensusRefused(
      `${dbPath} has no relay_task_queue table: it is not the relay's database. Point MOTEBIT_DB_PATH at the live relay database.`,
    );
  }
  for (const t of SETTLEMENT_TABLES) {
    if (!hasTable(t)) {
      throw new StraddleCensusRefused(
        `${dbPath} has no ${t} table: no entry's settlement can be read, so no count is printed. Point MOTEBIT_DB_PATH at the live relay database.`,
      );
    }
  }
  const rows = db.prepare("SELECT * FROM relay_task_queue ORDER BY task_id").all() as QueueRow[];

  const unparseable: string[] = [];
  const malformed: string[] = [];
  const blocking: StraddleCensus["blocking"] = [];
  for (const row of rows) {
    let entry: TaskQueueEntry;
    try {
      entry = rowToEntry(row);
    } catch (err: unknown) {
      unparseable.push(`${row.task_id} (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    const bad = malformedPredicateField(entry);
    if (bad != null) {
      malformed.push(`${row.task_id} (${bad})`);
      continue;
    }
    if (blocksStraddle(entry, () => settlementRowsFor(db, row.task_id).length > 0)) {
      blocking.push({ task_id: row.task_id, state: straddleStateOf(entry) });
    }
  }
  if (unparseable.length > 0) {
    throw new StraddleCensusRefused(
      `${unparseable.length} relay_task_queue row(s) did not parse with the relay's queue deserializer, so no count is printed: ${unparseable.join("; ")}. Inspect those rows before deploying.`,
    );
  }
  if (malformed.length > 0) {
    throw new StraddleCensusRefused(
      `${malformed.length} relay_task_queue row(s) carry a predicate field of the wrong type, so no count is printed: ${malformed.join("; ")}. Inspect those rows before deploying.`,
    );
  }
  return {
    db_path: dbPath,
    total_rows: rows.length,
    blocking_count: blocking.length,
    blocking,
  };
}

/**
 * The boot alarm (#923 PR 3a, design §4.6). At startup the relay names every
 * queue entry the census predicate counts — an unpinned priced entry admitted
 * under the previous release that the deploy's drain did not see out (the
 * drain residual, or a deploy that bypassed the workflow): warn
 * `straddle.unpinned_priced_entry_present` with the ids and states. Such an
 * entry keeps main's semantics (no PR 3a door reads it differently), so the
 * alarm is visibility only: it READS (the census's own reading, over the
 * relay's open handle), never writes, and never refuses boot — a census that
 * cannot complete is logged (`straddle.boot_census_failed`) and boot goes on.
 */
export function straddleBootAlarm(
  db: DatabaseDriver,
  log: {
    warn(msg: string, data?: Record<string, unknown>): void;
    error(msg: string, data?: Record<string, unknown>): void;
  },
): StraddleCensus | null {
  let census: StraddleCensus;
  try {
    census = takeStraddleCensus(db, "relay database (boot)");
  } catch (err: unknown) {
    log.error("straddle.boot_census_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (census.blocking_count > 0) {
    log.warn("straddle.unpinned_priced_entry_present", {
      count: census.blocking_count,
      task_ids: census.blocking.map((b) => b.task_id),
      entries: census.blocking,
    });
  }
  return census;
}

export interface StraddleCensusIo {
  env: { MOTEBIT_DB_PATH?: string };
  /** Opens the database read-only; the file must exist (scripts/straddle-census-open.ts). */
  open: (path: string) => DatabaseDriver;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * The census command. Returns the exit code: 0 with the JSON on `out`, or 1
 * with the reason on `err` and NOTHING on `out` (never a count it did not
 * compute).
 */
export function straddleCensusMain(io: StraddleCensusIo): number {
  let db: DatabaseDriver | undefined;
  try {
    const dbPath = censusDbPath(io.env);
    try {
      db = io.open(dbPath);
    } catch (err: unknown) {
      throw new StraddleCensusRefused(
        `cannot open ${dbPath} read-only (${err instanceof Error ? err.message : String(err)}): the census never creates or writes a database. Check MOTEBIT_DB_PATH.`,
        { cause: err },
      );
    }
    const census = takeStraddleCensus(db, dbPath);
    io.out(JSON.stringify(census));
    return 0;
  } catch (err: unknown) {
    io.err(`straddle-census: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db?.close();
  }
}
