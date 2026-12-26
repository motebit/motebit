/**
 * Tamper checks for `IdbEventStore.appendWithClock` on a duplicate event_id
 * (deferred from #964): it returns the clock the held event has, decided in
 * the one readwrite transaction that adds. Each property, removed alone, must
 * turn its test red.
 *
 *   node scripts/tampers/idb-append-duplicate-clock.ts
 *
 * Removals:
 *  - the lookup, with the old ConstraintError catch back (the defect: a
 *    duplicate returns the motebit's max);
 *  - the lookup's transaction: it runs in its own, before the append's;
 *  - the lookup's store-wide scope: a row under another motebit_id is missed;
 *  - the lookup's tombstoned rows: a tombstoned event is treated as absent;
 *  - the duplicate's no-write: it overwrites the held row;
 *  - the throw on a failed add: a ConstraintError returns a clock again;
 *  - the max read's transaction: it runs apart from the add;
 *  - the tombstone decision: the plain payload is stored.
 *
 * Every entry is (file, text to revert, test expected red); the shared runner
 * applies each in an isolated copy of the tree.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FILE = "packages/browser-persistence/src/event-store.ts";
const SUITE = "IdbEventStore appendWithClock duplicate";

const SIGNATURE =
  '  async appendWithClock(entry: Omit<EventLogEntry, "version_clock">): Promise<number> {\n';
const LOOKUP =
  "    const existing = (await idbRequest(store.get(entry.event_id))) as EventLogEntry | undefined;\n";
const RETURN_HELD = "    if (existing !== undefined) return existing.version_clock;\n";
const ADD = "    await idbRequest(store.add(fullEntry));\n    return clock;\n";
const ADD_CATCHING = [
  "    try {",
  "      await idbRequest(store.add(fullEntry));",
  "    } catch (err: unknown) {",
  '      if (err instanceof DOMException && err.name === "ConstraintError") return latestClock;',
  "      throw err;",
  "    }",
  "    return clock;",
  "",
].join("\n");

const ORIGINAL = "a duplicate after later events returns the original clock, not the max";
const UNCHANGED =
  "a duplicate leaves the stored row and the count unchanged, and the next new event takes max+1";
const TOMBSTONED =
  "a duplicate of a tombstoned event returns its original clock and leaves the tombstone";
const CONCURRENT =
  "concurrent appends with a duplicate among them: new events take distinct clocks, the duplicate its own";
const SAME_ID = "concurrent appends of one new event_id store it once and agree on its clock";
const CROSS =
  "an event_id held under another motebit_id returns that event's clock and writes nothing";
const PARITY = "returns what InMemoryEventStore returns for the same sequence";
const REDACTED =
  "a new event naming a deleted node is stored redacted, and its duplicate changes nothing";
const THROWS = "an add that fails throws, a ConstraintError included, and never returns a clock";

function entry(name: string, red: string, edits: Array<{ from: string; to: string }>): TamperEntry {
  return {
    name,
    pkg: "@motebit/browser-persistence",
    test: "src/__tests__/append-with-clock-duplicate.test.ts",
    edits: edits.map((e) => ({ file: FILE, ...e })),
    red: `${SUITE} ${red}`,
  };
}

const DEFECT = [
  { from: LOOKUP + RETURN_HELD, to: "" },
  { from: ADD, to: ADD_CATCHING },
];

const TAMPERS: TamperEntry[] = [
  ...[ORIGINAL, UNCHANGED, CONCURRENT, SAME_ID, CROSS, PARITY, REDACTED].map((red) =>
    entry(`no lookup, a failed add returns the max (the defect) — ${red}`, red, DEFECT),
  ),
  entry("the lookup runs in its own transaction before the append's", SAME_ID, [
    { from: LOOKUP + RETURN_HELD, to: "" },
    {
      from: SIGNATURE,
      to:
        SIGNATURE +
        LOOKUP.replace(
          "store.get(",
          'this.db.transaction("events", "readonly").objectStore("events").get(',
        ) +
        RETURN_HELD,
    },
  ]),
  entry("the lookup counts only the caller's own motebit_id", CROSS, [
    {
      from: RETURN_HELD,
      to: RETURN_HELD.replace(
        "existing !== undefined",
        "existing !== undefined && existing.motebit_id === entry.motebit_id",
      ),
    },
  ]),
  entry("the lookup skips a tombstoned row", TOMBSTONED, [
    {
      from: RETURN_HELD,
      to: RETURN_HELD.replace(
        "existing !== undefined",
        "existing !== undefined && !existing.tombstoned",
      ),
    },
  ]),
  entry("a duplicate overwrites the held row", UNCHANGED, [
    {
      from: RETURN_HELD,
      to: [
        "    if (existing !== undefined) {",
        "      await idbRequest(store.put({ ...entry, version_clock: existing.version_clock }));",
        "      return existing.version_clock;",
        "    }",
        "",
      ].join("\n"),
    },
  ]),
  entry("a ConstraintError from the add returns the max", THROWS, [
    { from: ADD, to: ADD_CATCHING },
  ]),
  entry("the max is read in its own transaction before the add's", CONCURRENT, [
    {
      from: SIGNATURE,
      to: `${SIGNATURE}    const apart = await this.getLatestClock(entry.motebit_id);\n`,
    },
    { from: "    const clock = latestClock + 1;\n", to: "    const clock = apart + 1;\n" },
  ]),
  entry("the plain payload is stored, not the tombstone-decided one", REDACTED, [
    {
      from: "const fullEntry = await this.storedEntry(tx, { ...entry, version_clock: clock });",
      to: "const fullEntry = { ...entry, version_clock: clock };",
    },
  ]),
];

await runTampers(TAMPERS, { root: ROOT });
