/**
 * Tamper checks for shared-database integrity, increment 0: opening a
 * database fails closed. Each entry re-opens one door and must turn its test
 * red.
 *
 *   - main's behaviour (catch-all fallback + a sql.js driver that reads the
 *     main file and writes it back ~1 s later): T9's S3 case loses the
 *     checkpointed rows;
 *   - main's behaviour on a module-load failure for a file path: T9's
 *     load-failure case loses them;
 *   - the catch-all alone, the sql.js file guard removed, the handle close
 *     dropped, an SQLite open error classified as a load failure (the probe
 *     opening the real path), the S3 repair hint removed;
 *   - the CLI: doctor not checking the real database, and main()'s handler
 *     not recognising the typed error.
 *
 *   node scripts/tampers/db-open-fail-closed.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEdit, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INDEX = "packages/persistence/src/index.ts";
const SQLJS = "packages/persistence/src/sqljs-driver.ts";
const PKG = "@motebit/persistence";
const T9_TEST = "src/__tests__/db-open-fail-closed.test.ts";
const SQLJS_TEST = "src/__tests__/sqljs-driver.test.ts";

const T9_S3 =
  "T9: a refused open never rewrites the shared file a schema failure (S3: events.device_id missing) refuses with schema_failed and the committed rows survive";
const T9_LOAD =
  "T9: a refused open never rewrites the shared file a module-load failure on a file path refuses with native_unavailable and the committed rows survive";

const FALLBACK_GUARD =
  "    if (\n" +
  "      err instanceof DatabaseOpenError &&\n" +
  '      err.kind === "native_unavailable" &&\n' +
  '      dbPath === ":memory:"\n' +
  "    ) {";

/** openMotebitDatabase falls back on ANY error (main's `catch {}`). */
const CATCH_ALL: TamperEdit = {
  file: INDEX,
  from: FALLBACK_GUARD,
  to: "    if (err instanceof Error) {",
};

/** The fallback applies to any path when the native driver cannot load. */
const FILE_FALLBACK_ON_LOAD_FAILURE: TamperEdit = {
  file: INDEX,
  from: FALLBACK_GUARD,
  to: '    if (err instanceof DatabaseOpenError && err.kind === "native_unavailable") {',
};

const SQLJS_GUARD =
  '    if (dbPath !== ":memory:") {\n' +
  "      throw new DatabaseOpenError(\n" +
  '        "open_failed",\n' +
  "        dbPath,\n" +
  "        new Error(\n" +
  '          "the sql.js driver is in-memory only: it cannot read a -wal and would overwrite the whole file",\n' +
  "        ),\n" +
  "      );\n" +
  "    }\n";

/** main's sql.js file mode: read the main file only, write the whole file back after 1 s. */
const SQLJS_FILE_WRITEBACK: TamperEdit[] = [
  { file: SQLJS, from: SQLJS_GUARD, to: "" },
  {
    file: SQLJS,
    from: "    return new SqlJsDriver(new SQL.Database());\n",
    to:
      '    if (dbPath === ":memory:") return new SqlJsDriver(new SQL.Database());\n' +
      '    const fsm = await import("node:fs");\n' +
      "    let data: Uint8Array | undefined;\n" +
      "    try {\n" +
      "      data = new Uint8Array(fsm.readFileSync(dbPath));\n" +
      "    } catch {\n" +
      "      data = undefined;\n" +
      "    }\n" +
      "    const d = new SqlJsDriver(new SQL.Database(data));\n" +
      "    setTimeout(() => {\n" +
      "      try {\n" +
      "        fsm.writeFileSync(dbPath, Buffer.from(d.db.export()));\n" +
      "      } catch {\n" +
      "        // closed\n" +
      "      }\n" +
      "    }, 1000);\n" +
      "    return d;\n",
  },
];

const TAMPERS: TamperEntry[] = [
  {
    name: "main's behaviour: catch-all fallback + sql.js file write-back (S3 schema failure)",
    edits: [CATCH_ALL, ...SQLJS_FILE_WRITEBACK],
    pkg: PKG,
    test: T9_TEST,
    red: T9_S3,
  },
  {
    name: "main's behaviour on a load failure: a file path falls back + sql.js file write-back",
    edits: [FILE_FALLBACK_ON_LOAD_FAILURE, ...SQLJS_FILE_WRITEBACK],
    pkg: PKG,
    test: T9_TEST,
    red: T9_LOAD,
  },
  {
    name: "catch-all fallback restored (sql.js guard intact)",
    edits: [CATCH_ALL],
    pkg: PKG,
    test: T9_TEST,
    red: T9_S3,
  },
  {
    name: "a file path falls back on a load failure (sql.js guard intact)",
    edits: [FILE_FALLBACK_ON_LOAD_FAILURE],
    pkg: PKG,
    test: T9_TEST,
    red: T9_LOAD,
  },
  {
    name: "SqlJsDriver accepts a file path again",
    edits: [{ file: SQLJS, from: SQLJS_GUARD, to: "" }],
    pkg: PKG,
    test: SQLJS_TEST,
    red: "sql.js driver refuses a file path throws DatabaseOpenError for a new file path and creates no file",
  },
  {
    name: "the better-sqlite3 handle is not closed on a schema failure",
    edits: [
      {
        file: INDEX,
        from:
          "    const repair = knownRepair(driver);\n" +
          "    try {\n" +
          "      driver.close();\n" +
          "    } catch {",
        to: "    const repair = knownRepair(driver);\n    try {\n      void driver;\n    } catch {",
      },
    ],
    pkg: PKG,
    test: T9_TEST,
    red: "a refused open closes every better-sqlite3 handle it made on a schema failure (S3) the file handle is closed",
  },
  {
    name: "an SQLite open error is classified as a load failure (the probe opens the real path)",
    edits: [
      {
        file: INDEX,
        from: '    const probe = new Database(":memory:");',
        to: "    const probe = new Database(dbPath);",
      },
    ],
    pkg: PKG,
    test: T9_TEST,
    red: "load-phase classification an SQLite error opening the file (SQLITE_CANTOPEN on a directory) is open_failed, never a load failure",
  },
  {
    name: "the S3 repair hint is dropped",
    edits: [
      {
        file: INDEX,
        from: '      return "ALTER TABLE events ADD COLUMN device_id TEXT";',
        to: "      return undefined;",
      },
    ],
    pkg: PKG,
    test: T9_TEST,
    red: T9_S3,
  },
  {
    name: "doctor does not check the real database",
    edits: [
      {
        file: "apps/cli/src/subcommands/doctor.ts",
        from: "  checks.push(dbCheck);\n",
        to: "",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/db-open-refused.test.ts",
    red: "a refused database open is reported and exits non-zero motebit doctor fails the Database check with the cause and the repair",
  },
  {
    name: "main()'s handler does not recognise the typed error",
    edits: [
      {
        file: "apps/cli/src/database-open.ts",
        from: "  if (!(err instanceof DatabaseOpenError)) return null;",
        to: "  if (!(err instanceof DatabaseOpenError) || err.kind.length > 0) return null;",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/db-open-refused.test.ts",
    red: "a refused database open is reported and exits non-zero every other command's open reaches main()'s handler as a clean message",
  },
  // Follow-up: the two CLI sites that swallowed the open (main's `catch {}`).
  {
    name: "`motebit credentials` swallows a refused open again (relay-only list)",
    edits: [
      {
        file: "apps/cli/src/subcommands/credentials.ts",
        from: "  if (existsSync(dbPath)) {\n",
        to:
          "  if (\n" +
          "    existsSync(dbPath) &&\n" +
          "    (await openMotebitDatabase(dbPath).then(\n" +
          "      (d) => (d.close(), true),\n" +
          "      () => false,\n" +
          "    ))\n" +
          "  ) {\n",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/db-open-refused.test.ts",
    red: "a refused database open is reported and exits non-zero motebit credentials refuses instead of listing relay-only credentials",
  },
  {
    name: "`motebit grant list` swallows a refused open again (spend shown as 0)",
    edits: [
      {
        file: "apps/cli/src/subcommands/grant.ts",
        from: "  if (!existsSync(dbPath)) return spent;\n",
        to:
          "  if (\n" +
          "    !existsSync(dbPath) ||\n" +
          "    !(await openMotebitDatabase(dbPath).then(\n" +
          "      (d) => (d.close(), true),\n" +
          "      () => false,\n" +
          "    ))\n" +
          "  )\n" +
          "    return spent;\n",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/db-open-refused.test.ts",
    red: "a refused database open is reported and exits non-zero motebit grant list refuses instead of showing the spend as 0",
  },
  {
    name: "`motebit grant list` drops its missing-file guard (a read creates the database)",
    edits: [
      {
        file: "apps/cli/src/subcommands/grant.ts",
        from: "  if (!existsSync(dbPath)) return spent;\n",
        to: "",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/db-open-refused.test.ts",
    red: "a refused database open is reported and exits non-zero motebit grant list on a fresh machine (no database file) lists the grant and creates no file",
  },
  {
    name: "recovery commands double-quote the path (breaks on a path with a quote)",
    edits: [
      {
        file: "packages/persistence/src/driver.ts",
        from: String.raw`  return ` + "`'${s.replace(/'/g, `'\\\\''`)}'`;",
        to: '  return `"${s}"`;',
      },
    ],
    pkg: PKG,
    test: T9_TEST,
    red: "the S3 recovery commands are quoted for the shell backup and repair run verbatim on a path with ' \" \\ and spaces, and the database then opens",
  },
];

void runTampers(TAMPERS, { root: ROOT });
