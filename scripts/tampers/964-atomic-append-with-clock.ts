/**
 * #964 tamper checks — the Tauri (desktop) and expo-sqlite (mobile) event
 * stores assign `version_clock` atomically, inside the one INSERT. Each fix,
 * removed alone, must turn its interleaving test red.
 *
 *   node scripts/tampers/964-atomic-append-with-clock.ts
 *
 * Five removals per store:
 *  - the method is gone, so `EventStore.appendWithClock` takes its
 *    non-atomic read-max-then-append fallback (main's behaviour);
 *  - the method stays but reads the max in a separate call before the
 *    INSERT (the race moved inside the adapter);
 *  - the plain payload is stored instead of the tombstone-decided one
 *    (a deleted node's content lands unredacted);
 *  - the tombstoned flag is hard-coded to 0;
 *  - the tombstone-table ensure before the INSERT is dropped (on desktop
 *    the constructor's background ensure would otherwise mask it).
 *
 * Every entry is (file, text to revert, test expected red); the shared runner
 * applies each in an isolated copy of the tree.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const STORES = [
  {
    label: "TauriEventStore",
    pkg: "@motebit/desktop",
    file: "apps/desktop/src/tauri-storage.ts",
    test: "src/__tests__/tauri-append-with-clock-964.test.ts",
    params: "        ...payload.params,",
    ensure: [
      "    // The payload is decided in the same statement (see append).",
      "    const payload = storedPayloadSql(entry);",
      '    if (payload.expr !== "?") await this.ensureTombstoneTable();',
    ].join("\n"),
    noTable: "appendWithClock on a file with no tombstone table waits for the store's ensure",
  },
  {
    label: "ExpoSqliteEventStore",
    pkg: "@motebit/mobile",
    file: "apps/mobile/src/adapters/expo-sqlite.ts",
    test: "src/__tests__/expo-sqlite-append-with-clock-964.test.ts",
    params: "        ...(payload.params as (string | number | null)[]),",
    ensure: [
      "    // (see append).",
      "    const payload = storedPayloadSql(entry);",
      '    if (payload.expr !== "?") this.ensureTombstoneTable();',
    ].join("\n"),
    noTable: "appendWithClock on a database with no tombstone table creates it first",
  },
] as const;

const RACE = "an append racing a concurrent append and a push-cursor advance is still pushed";
const CONCURRENT = "two concurrent appends take distinct clocks";
const REDACTED =
  "an appendWithClock for a deleted node stores it redacted, with the tombstoned flag append stores";
const SUBQUERY_PARAM = "        entry.motebit_id, // for the subquery WHERE clause";

const TAMPERS: TamperEntry[] = STORES.flatMap((s): TamperEntry[] => {
  const removed = {
    file: s.file,
    from: '  async appendWithClock(entry: Omit<EventLogEntry, "version_clock">): Promise<number> {',
    to: '  async appendWithClockRemoved(entry: Omit<EventLogEntry, "version_clock">): Promise<number> {',
  };
  return [
    {
      name: `${s.label}: no adapter appendWithClock (wrapper fallback) — race`,
      pkg: s.pkg,
      test: s.test,
      edits: [removed],
      red: `${s.label} appendWithClock (#964) ${RACE}`,
    },
    {
      name: `${s.label}: no adapter appendWithClock (wrapper fallback) — concurrent appends`,
      pkg: s.pkg,
      test: s.test,
      edits: [removed],
      red: `${s.label} appendWithClock (#964) ${CONCURRENT}`,
    },
    {
      name: `${s.label}: max read in a separate call before the INSERT — race`,
      pkg: s.pkg,
      test: s.test,
      edits: [
        {
          file: s.file,
          from: "(SELECT COALESCE(MAX(version_clock), 0) + 1 FROM events WHERE motebit_id = ?), ?, ?)`,",
          to: "?, ?, ?)`,",
        },
        {
          file: s.file,
          from: "        entry.motebit_id, // for the subquery WHERE clause",
          to: "        (await this.getLatestClock(entry.motebit_id)) + 1, // read apart from the INSERT",
        },
      ],
      red: `${s.label} appendWithClock (#964) ${RACE}`,
    },
    {
      name: `${s.label}: the plain payload is stored, not the tombstone-decided one`,
      pkg: s.pkg,
      test: s.test,
      edits: [
        {
          file: s.file,
          from: "${payload.expr}, (SELECT COALESCE(MAX(version_clock), 0) + 1",
          to: "?, (SELECT COALESCE(MAX(version_clock), 0) + 1",
        },
        {
          file: s.file,
          from: `${s.params}\n${SUBQUERY_PARAM}`,
          to: `        JSON.stringify(entry.payload),\n${SUBQUERY_PARAM}`,
        },
      ],
      red: `${s.label} appendWithClock (#964) ${REDACTED}`,
    },
    {
      name: `${s.label}: the tombstoned flag is hard-coded to 0`,
      pkg: s.pkg,
      test: s.test,
      edits: [
        {
          file: s.file,
          from: "        entry.tombstoned ? 1 : 0,\n      ],\n    );\n    // The assigned clock",
          to: "        0,\n      ],\n    );\n    // The assigned clock",
        },
      ],
      red: `${s.label} appendWithClock (#964) ${REDACTED}`,
    },
    {
      name: `${s.label}: no tombstone-table ensure before the INSERT`,
      pkg: s.pkg,
      test: s.test,
      edits: [
        {
          file: s.file,
          from: s.ensure,
          to: s.ensure.split("\n").slice(0, 2).join("\n"),
        },
      ],
      red: `${s.label} appendWithClock (#964) ${s.noTable}`,
    },
  ];
});

await runTampers(TAMPERS, { root: ROOT });
