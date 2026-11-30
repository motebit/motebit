---
"motebit": patch
---

Opening the database fails closed instead of silently losing data.

Before this change, when better-sqlite3 hit any error at open, the CLI fell back to the in-memory sql.js driver. That included a schema or prepare error, for example a `motebit.db` that a desktop build created first and that lacks `events.device_id`. sql.js reads only the main file and ignores the `-wal`. About a second later it wrote the whole file back, which destroyed rows that other processes (the desktop, another CLI) had committed.

Now:

- A database file is never opened with sql.js. If better-sqlite3 cannot load (the module is missing, or the native binary was built for another Node ABI), the CLI refuses with a typed `DatabaseOpenError` (`native_unavailable`). The error names both ABIs and the recovery: `npm rebuild -g motebit`, reinstall, or switch back to the Node major motebit was installed under.
- An open or schema failure is reported as `open_failed` or `schema_failed`, and the database handle is closed. For the desktop-first shape, the message names the exact manual repair, `ALTER TABLE events ADD COLUMN device_id TEXT`, and says to back up the file with `sqlite3 .backup` first. Nothing is repaired automatically. The recovery commands use POSIX-shell quoting; in Windows `cmd.exe`, use double quotes instead.
- Every command prints the error's message and exits non-zero. This includes `motebit credentials` and `motebit grant list` / `show`, which used to ignore an open failure and show relay-only credentials or a spend of 0. A database file that does not exist yet is still fine. These two commands now also fail on any database error after the open, such as a malformed stored credential row or a store read error, where they used to swallow it. This is deliberate: they fail closed rather than show a partial answer. `motebit doctor` checks the real database and fails with the cause and the repair. Its driver self-check uses only a throwaway file.
