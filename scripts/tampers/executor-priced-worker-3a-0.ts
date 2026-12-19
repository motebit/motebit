/**
 * #923 PR 3a-0 tamper checks — the straddle census (design rev 7.1 §4.6,
 * §5.2 mutants M60 and M63).
 *
 * Sites:
 *   - `blocksStraddle` / `straddleStateOf` (services/relay/src/straddle-predicate.ts):
 *     the one predicate the census (and PR 3a's boot alarm) reads. M60: every
 *     clause, removed, and the state derivation, collapsed. Red: cell 7.
 *   - `openRelayDbReadOnly` (services/relay/scripts/straddle-census-open.ts):
 *     read-only, the file must exist. M63.
 *   - `censusDbPath` / `takeStraddleCensus` (services/relay/src/straddle-census.ts):
 *     the path refusal, the `relay_task_queue` and settlement-table
 *     assertions, the parse-failure and field-type refusals, and a failing
 *     settlement lookup never read as settled (cold review mutant B). M63.
 *   - `settlementRowsFor` (services/relay/src/task-answer.ts), the relay's own
 *     lookup the census reads: mutant A (one table only). Red: cell 7.
 *   - Mutants D and E: the pin read raw, "not P2P" read as "=== relay".
 *
 * Not an entry, measured: dropping `fileMustExist` ALONE is an equivalent
 * mutant — better-sqlite3 opened `readonly` already refuses a missing file
 * (SQLITE_CANTOPEN), so no test can see it. The open entries below drop
 * `readonly` alone, and both options together.
 *
 *   node scripts/tampers/executor-priced-worker-3a-0.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PKG = "@motebit/relay";
const PREDICATE = "services/relay/src/straddle-predicate.ts";
const CENSUS = "services/relay/src/straddle-census.ts";
const OPEN = "services/relay/scripts/straddle-census-open.ts";
const TASK_ANSWER = "services/relay/src/task-answer.ts";

const CELLS = "src/__tests__/executor-is-priced-worker.test.ts";
const GUARDS = "src/__tests__/straddle-census.test.ts";

const CELL7 =
  "#923 PR 3a-0: the straddle census [cell 7][3a-0] census predicate on a seeded queue: counts unpinned + priced + relay + unsettled in each state, none of expired_unclaimed / pinned / P2P / free / settled";
const G = "#923 PR 3a-0: the straddle census's guards";
const RED = {
  missingDb: `${G} M63: a missing database exits non-zero, prints no count, and creates no file`,
  noTable: `${G} M63: a database without relay_task_queue exits non-zero, naming the guard`,
  envPath: `${G} MOTEBIT_DB_PATH unset, empty or :memory: exits non-zero with no count`,
  unparseable: `${G} an unparseable task_json row exits non-zero with no count, naming the row`,
  readOnly: `${G} the census never writes: SQLite refuses a write on its handle, the database file's bytes and mtime are unchanged, and the WAL stays empty`,
  noFedSettlements: `${G} a database without relay_federation_settlements exits non-zero with no count, even with only free entries queued`,
  noSettlements: `${G} a database without relay_settlements exits non-zero with no count, even with only free entries queued`,
  lookupFails: `${G} a settlement lookup that fails (a settlement table without receipt_signature) exits non-zero; it is never read as settled`,
  badPrice: `${G} a predicate field of the wrong type (price_snapshot: "abc") exits non-zero with no count, naming the row`,
  badExpired: `${G} a predicate field of the wrong type (expired_unclaimed: false) exits non-zero with no count, naming the row`,
};

const guard = (name: string, file: string, from: string, to: string, red: string): TamperEntry => ({
  name,
  edits: [{ file, from, to }],
  pkg: PKG,
  test: GUARDS,
  red,
});

const cell7 = (name: string, from: string, to: string, file = PREDICATE): TamperEntry => ({
  name,
  edits: [{ file, from, to }],
  pkg: PKG,
  test: CELLS,
  red: CELL7,
  only: true,
});

const TAMPERS: TamperEntry[] = [
  // ── M60 census-predicate ────────────────────────────────────────────────
  cell7("M60: the census counts expired_unclaimed", "    entry.expired_unclaimed == null &&\n", ""),
  cell7(
    "M60: the census drops answered-unsettled (an answered entry read as done)",
    "    pinOf(entry) == null &&\n",
    "    pinOf(entry) == null &&\n    entry.receipt == null &&\n",
  ),
  cell7("M60 (clause): the pin clause dropped", "    pinOf(entry) == null &&\n", ""),
  cell7("M60 (clause): the price clause dropped", "    (entry.price_snapshot ?? 0) > 0 &&\n", ""),
  cell7("M60 (clause): the P2P clause dropped", '    entry.settlement_mode !== "p2p" &&\n', ""),
  cell7(
    "M60 (mutant D): the pin read raw, so an empty-string pin reads as pinned",
    "    pinOf(entry) == null &&\n",
    "    entry.pinned_executor == null &&\n",
  ),
  cell7(
    'M60 (mutant E): "not P2P" read as "=== relay", so an entry with no settlement_mode is dropped',
    '    entry.settlement_mode !== "p2p" &&\n',
    '    entry.settlement_mode === "relay" &&\n',
  ),
  cell7(
    "M60 (mutant A): the settlement lookup reads relay_settlements only",
    "FROM relay_federation_settlements WHERE task_id = ?",
    "FROM relay_federation_settlements WHERE 0 AND task_id = ?",
    TASK_ANSWER,
  ),
  cell7(
    "M60 (clause): the settlement-row clause dropped",
    "    entry.expired_unclaimed == null &&\n    !hasSettlementRow()\n",
    "    entry.expired_unclaimed == null\n",
  ),
  cell7(
    "M60 (state): answered-unsettled not derived from the answer",
    '  if (entry.receipt != null) return "answered-unsettled";\n',
    "",
  ),
  cell7(
    "M60 (state): an undetermined grant read as renewing",
    'undeterminedOf(entry) != null ? "claimed-undetermined" : "claimed-renewing"',
    '(undeterminedOf(entry) as unknown) === "never" ? "claimed-undetermined" : "claimed-renewing"',
  ),

  // ── M63 census-opens-wrong-db ───────────────────────────────────────────
  {
    name: "M63: opened read-write (readonly dropped)",
    edits: [
      {
        file: OPEN,
        from: "{ readonly: true, fileMustExist: true }",
        to: "{ readonly: false, fileMustExist: true }",
      },
    ],
    pkg: PKG,
    test: GUARDS,
    red: RED.readOnly,
  },
  {
    name: "M63: opened without readonly and fileMustExist (a missing path is created)",
    edits: [
      {
        file: OPEN,
        from: "{ readonly: true, fileMustExist: true }",
        to: "{ readonly: false, fileMustExist: false }",
      },
    ],
    pkg: PKG,
    test: GUARDS,
    red: RED.missingDb,
  },
  {
    name: "M63: the relay_task_queue assertion dropped",
    edits: [
      {
        file: CENSUS,
        from: '  if (!hasTable("relay_task_queue")) {\n',
        to: '  if ((false as boolean) && !hasTable("relay_task_queue")) {\n',
      },
    ],
    pkg: PKG,
    test: GUARDS,
    red: RED.noTable,
  },
  {
    name: "M63: the empty / :memory: path refusal dropped (only unset refused)",
    edits: [
      {
        file: CENSUS,
        from: '  if (path == null || path === "" || path === ":memory:") {\n',
        to: "  if (path == null) {\n",
      },
    ],
    pkg: PKG,
    test: GUARDS,
    red: RED.envPath,
  },
  {
    name: "M63: a row that does not parse is skipped instead of failing the run",
    edits: [
      {
        file: CENSUS,
        from: "  if (unparseable.length > 0) {\n",
        to: "  if ((false as boolean) && unparseable.length > 0) {\n",
      },
    ],
    pkg: PKG,
    test: GUARDS,
    red: RED.unparseable,
  },
  guard(
    "M63: the settlement-table assertion dropped (relay_federation_settlements missing, free-only queue)",
    CENSUS,
    "    if (!hasTable(t)) {\n",
    "    if ((false as boolean) && !hasTable(t)) {\n",
    RED.noFedSettlements,
  ),
  guard(
    "M63: the settlement-table assertion dropped (relay_settlements missing, free-only queue)",
    CENSUS,
    "    if (!hasTable(t)) {\n",
    "    if ((false as boolean) && !hasTable(t)) {\n",
    RED.noSettlements,
  ),
  guard(
    "M63 (mutant B): a failing settlement lookup read as settled",
    CENSUS,
    "    if (blocksStraddle(entry, () => settlementRowsFor(db, row.task_id).length > 0)) {\n",
    "    if (\n      blocksStraddle(entry, () => {\n        try {\n          return settlementRowsFor(db, row.task_id).length > 0;\n        } catch {\n          return true;\n        }\n      })\n    ) {\n",
    RED.lookupFails,
  ),
  guard(
    "M63: the predicate-field type check dropped (price_snapshot)",
    CENSUS,
    "    if (bad != null) {\n",
    "    if ((false as boolean) && bad != null) {\n",
    RED.badPrice,
  ),
  guard(
    "M63: the predicate-field type check dropped (expired_unclaimed)",
    CENSUS,
    "    if (bad != null) {\n",
    "    if ((false as boolean) && bad != null) {\n",
    RED.badExpired,
  ),
];

await runTampers(TAMPERS, { root: ROOT });
