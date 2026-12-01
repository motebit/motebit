/**
 * Tamper checks for "contain local memory redaction": a signed local
 * memory delete logically redacts the node's content from the local event
 * log, and a durable tombstone set keeps it out on every later write.
 * Each entry removes one guard and must turn its test red.
 *
 *   - DeleteManager: the redaction (also the capability probe) removed; the
 *     fail-closed throw removed; the redaction moved after the certificate
 *     is signed.
 *   - The shared rule (event-log deleted-memory.ts): the
 *     memory_consolidated branch dropped; the tombstone lookup turned into
 *     a prefix match (n1 would redact n10).
 *   - The in-memory adapter: its write-path check dropped; its tombstone
 *     set not written.
 *   - Each adapter (SQLite persistence on a file, IndexedDB, Tauri, Expo):
 *     its redaction dropped or narrowed to memory_formed (main's shape); its
 *     tombstone row not written (compaction then lets content back); its
 *     write-path check dropped on append and on appendWithClock (SQLite,
 *     IndexedDB); IndexedDB resolving before commit; Tauri checking in one
 *     IPC and writing in another (the reviewer's race).
 *
 *   node scripts/tampers/local-memory-redaction.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PRIVACY = "packages/privacy-layer/src/index.ts";
const PRIVACY_TEST = "src/__tests__/local-memory-redaction.test.ts";
const PRIVACY_DESCRIBE = "local memory redaction on a signed delete";
const RULE = "packages/event-log/src/deleted-memory.ts";
const IN_MEMORY = "packages/event-log/src/index.ts";
const IN_MEMORY_TEST = "src/__tests__/deleted-memory.test.ts";
const IN_MEMORY_DESCRIBE = "InMemoryEventStore deleted-memory redaction";
const PERSISTENCE = "packages/persistence/src/index.ts";
const IDB = "packages/browser-persistence/src/event-store.ts";
const TAURI = "apps/desktop/src/tauri-storage.ts";
const EXPO = "apps/mobile/src/adapters/expo-sqlite.ts";

const SCENARIO =
  "a signed delete redacts the node's content from the event log; replay stays redacted";
const COMPACTION =
  "after compaction, a re-pulled memory_formed (same id and a new id) is stored redacted";

const SQLITE = "SqliteEventStore local memory redaction (file-backed)";
const IDB_D = "IdbEventStore local memory redaction";
const TAURI_D = "TauriEventStore local memory redaction (file-backed)";
const EXPO_D = "ExpoSqliteEventStore local memory redaction (file-backed)";

const PLAIN = 'const payload = { expr: "?", params: [JSON.stringify(entry.payload)] };';

const persistence = (name: string, edits: TamperEntry["edits"], red: string): TamperEntry => ({
  name,
  edits,
  pkg: "@motebit/persistence",
  test: "src/__tests__/local-memory-redaction.test.ts",
  red: `${SQLITE} ${red}`,
});
const idb = (name: string, edits: TamperEntry["edits"], red: string): TamperEntry => ({
  name,
  edits,
  pkg: "@motebit/browser-persistence",
  test: "src/__tests__/local-memory-redaction.test.ts",
  red: `${IDB_D} ${red}`,
});
const tauri = (name: string, edits: TamperEntry["edits"], red: string): TamperEntry => ({
  name,
  edits,
  pkg: "@motebit/desktop",
  test: "src/__tests__/tauri-memory-redaction.test.ts",
  red: `${TAURI_D} ${red}`,
});
const expo = (name: string, edits: TamperEntry["edits"], red: string): TamperEntry => ({
  name,
  edits,
  pkg: "@motebit/mobile",
  test: "src/__tests__/expo-sqlite-memory-redaction.test.ts",
  red: `${EXPO_D} ${red}`,
});

const TAMPERS: TamperEntry[] = [
  // --- DeleteManager ---
  {
    name: "DeleteManager: no redaction before the intent record",
    edits: [
      {
        file: PRIVACY,
        from: "    await this.redactEventContent(nodeId);\n\n    await this.eventStore.appendWithClock({",
        to: "    await this.eventStore.appendWithClock({",
      },
    ],
    pkg: "@motebit/privacy-layer",
    test: PRIVACY_TEST,
    red: `${PRIVACY_DESCRIBE} fails closed with a typed error when the store cannot redact: no cert, nothing written`,
  },
  {
    name: "DeleteManager: an unredactable store is not refused",
    edits: [
      {
        file: PRIVACY,
        from: "    if (!result.supported) throw new MemoryRedactionUnavailableError(nodeId);\n",
        to: "",
      },
    ],
    pkg: "@motebit/privacy-layer",
    test: PRIVACY_TEST,
    red: `${PRIVACY_DESCRIBE} fails closed with a typed error when the store cannot redact: no cert, nothing written`,
  },
  {
    name: "DeleteManager: redaction after the certificate is signed",
    edits: [
      {
        file: PRIVACY,
        from: "    await this.redactEventContent(nodeId);\n\n    await this.eventStore.appendWithClock({",
        to: "    await this.eventStore.appendWithClock({",
      },
      {
        file: PRIVACY,
        from: "    // Erase the memory node row (decision 7: erase, not soft tombstone).\n",
        to: "    await this.redactEventContent(nodeId);\n    // Erase the memory node row (decision 7: erase, not soft tombstone).\n",
      },
    ],
    pkg: "@motebit/privacy-layer",
    test: PRIVACY_TEST,
    red: `${PRIVACY_DESCRIBE} redacts the event log before the certificate is signed`,
  },

  // --- shared rule + in-memory adapter ---
  {
    name: "rule: memory_consolidated reason not redacted",
    edits: [
      {
        file: RULE,
        from: "    if (p.existing_node_id !== nodeId && p.new_node_id !== nodeId) return null;\n",
        to: "    if (p.existing_node_id !== nodeId || p.new_node_id !== nodeId) return null;\n",
      },
    ],
    pkg: "@motebit/event-log",
    test: IN_MEMORY_TEST,
    red: `${IN_MEMORY_DESCRIBE} redactMemoryContent covers memory_consolidated as well as memory_formed`,
  },
  {
    name: "rule: tombstone lookup is a prefix match (deleting n1 redacts n10)",
    edits: [
      {
        file: RULE,
        from: '"EXISTS (SELECT 1 FROM deleted_memory_nodes WHERE motebit_id = ? AND node_id = ?)"',
        to: "\"EXISTS (SELECT 1 FROM deleted_memory_nodes WHERE motebit_id = ? AND ? LIKE node_id || '%')\"",
      },
    ],
    rebuild: ["@motebit/event-log"],
    pkg: "@motebit/persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: `${SQLITE} deleting n1 does not redact n10 (the LIKE prefilter is never the authority)`,
  },
  {
    name: "in-memory adapter: no write-path tombstone check",
    edits: [
      {
        file: IN_MEMORY,
        from: "    if (memoryNodeIdsCarried(entry.event_type, entry.payload).length === 0) return entry.payload;\n",
        to: "    if (memoryNodeIdsCarried(entry.event_type, entry.payload).length >= 0) return entry.payload;\n",
      },
    ],
    pkg: "@motebit/event-log",
    test: IN_MEMORY_TEST,
    red: `${IN_MEMORY_DESCRIBE} stores an event carrying a deleted node's content redacted (append and appendWithClock)`,
  },
  {
    name: "in-memory adapter: tombstone set not written",
    edits: [
      { file: IN_MEMORY, from: "    this.deletedNodes.add(`${motebitId}\\0${nodeId}`);\n", to: "" },
    ],
    pkg: "@motebit/event-log",
    test: IN_MEMORY_TEST,
    red: `${IN_MEMORY_DESCRIBE} the tombstone set survives compaction: a re-pulled event (same id or new) is stored redacted`,
  },

  // --- SQLite persistence (file-backed) ---
  persistence(
    "persistence: redaction narrowed to memory_formed (main's shape)",
    [
      {
        file: PERSISTENCE,
        from: "        const redacted = redactPayloadForDeletedNode(row.event_type, payload, nodeId);\n        if (redacted === null) continue;\n        update.run(",
        to: '        const redacted =\n          row.event_type === "memory_formed"\n            ? redactPayloadForDeletedNode(row.event_type, payload, nodeId)\n            : null;\n        if (redacted === null) continue;\n        update.run(',
      },
    ],
    "a signed delete redacts the node's content from the event log, durable across reopen; replay stays redacted",
  ),
  persistence(
    "persistence: tombstone row not written",
    [
      {
        file: PERSISTENCE,
        from: "      this.db.prepare(DELETED_NODE_INSERT_SQL).run(motebitId, nodeId);\n",
        to: "",
      },
    ],
    COMPACTION,
  ),
  persistence(
    "persistence: append skips the tombstone check",
    [
      {
        file: PERSISTENCE,
        from: "    // An event naming no node has the plain `?` expression.\n    const payload = storedPayloadSql(entry);\n",
        to: `    // An event naming no node has the plain \`?\` expression.\n    ${PLAIN}\n`,
      },
    ],
    COMPACTION,
  ),
  persistence(
    "persistence: appendWithClock skips the tombstone check (reviewer)",
    [
      {
        file: PERSISTENCE,
        from: "    // The payload is decided in the same statement (see append).\n    const payload = storedPayloadSql(entry);\n",
        to: `    // The payload is decided in the same statement (see append).\n    ${PLAIN}\n`,
      },
    ],
    "appendWithClock after a delete stores an event naming the node redacted",
  ),
  {
    name: "rule: the write-path check also scans the log's payloads (a COUNT(*) log scan, the pre-tombstone shape)",
    edits: [
      {
        file: RULE,
        from: '"EXISTS (SELECT 1 FROM deleted_memory_nodes WHERE motebit_id = ? AND node_id = ?)"',
        to: "\"(SELECT COUNT(*) FROM events WHERE payload LIKE '%delete_requested%') >= 0 AND EXISTS (SELECT 1 FROM deleted_memory_nodes WHERE motebit_id = ? AND node_id = ?)\"",
      },
    ],
    rebuild: ["@motebit/event-log"],
    pkg: "@motebit/persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: `${SQLITE} the write-path check is an indexed lookup: the INSERT's plan SEARCHes deleted_memory_nodes and never SCANs events`,
  },

  // --- IndexedDB ---
  idb(
    "IndexedDB: no redactMemoryContent (delete refused, nothing redacted)",
    [
      {
        file: IDB,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    SCENARIO,
  ),
  idb(
    "IndexedDB: tombstone not written",
    [
      {
        file: IDB,
        from: "    tx.objectStore(DELETED_NODES).put({ motebit_id: motebitId, node_id: nodeId });\n",
        to: "",
      },
    ],
    COMPACTION,
  ),
  idb(
    "IndexedDB: append skips the tombstone check",
    [
      {
        file: IDB,
        from: "      await idbRequest(store.add(await this.storedEntry(tx, entry)));",
        to: "      await idbRequest(store.add(entry));",
      },
    ],
    COMPACTION,
  ),
  idb(
    "IndexedDB: appendWithClock skips the tombstone check (reviewer)",
    [
      {
        file: IDB,
        from: "    const fullEntry = await this.storedEntry(tx, { ...entry, version_clock: clock });",
        to: "    const fullEntry = { ...entry, version_clock: clock };",
      },
    ],
    "appendWithClock after a delete stores an event naming the node redacted",
  ),
  idb(
    "IndexedDB: redactMemoryContent resolves at the cursor's end, before commit",
    [
      {
        file: IDB,
        from: "        if (!cursor) return;\n",
        to: "        if (!cursor) return resolve(changed);\n",
      },
    ],
    "redactMemoryContent resolves only on commit: an aborted transaction rejects",
  ),

  idb(
    "IndexedDB: the write-path check counts the motebit's log (a scan)",
    [
      {
        file: IDB,
        from: "    if (ids.length === 0) return entry;\n",
        to:
          "    if (ids.length === 0) return entry;\n" +
          '    await idbRequest(tx.objectStore("events").index("motebit_clock").count(\n' +
          "      IDBKeyRange.bound([entry.motebit_id, -Infinity], [entry.motebit_id, Infinity]),\n" +
          "    ));\n",
      },
    ],
    "the write-path check is a keyed lookup: an append touches deleted_memory_nodes by key and events only to add",
  ),

  // --- Tauri (desktop) ---
  tauri(
    "Tauri: no redactMemoryContent (delete refused, nothing redacted)",
    [
      {
        file: TAURI,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    SCENARIO,
  ),
  tauri(
    "Tauri: tombstone row not written",
    [
      {
        file: TAURI,
        from: "    await dbExecute(this.invoke, DELETED_NODE_INSERT_SQL, [motebitId, nodeId]);\n",
        to: "",
      },
    ],
    COMPACTION,
  ),
  tauri(
    "Tauri: tombstone checked in one IPC, written in another (reviewer's race)",
    [
      {
        file: TAURI,
        from: "    const payload = storedPayloadSql(entry);\n",
        to:
          "    const looked = await dbQuery<{ n: number }>(\n" +
          "      this.invoke,\n" +
          '      "SELECT COUNT(*) AS n FROM deleted_memory_nodes WHERE motebit_id = ? AND node_id = ?",\n' +
          "      [entry.motebit_id, String((entry.payload as { node_id?: unknown }).node_id)],\n" +
          "    );\n" +
          "    const payload =\n" +
          "      looked[0]!.n > 0\n" +
          "        ? storedPayloadSql(entry)\n" +
          '        : { expr: "?", params: [JSON.stringify(entry.payload)] };\n',
      },
    ],
    "an append whose INSERT lands after a concurrent delete is stored redacted (check and write are one statement)",
  ),

  tauri(
    "Tauri: tombstone table not ensured at construction (shared CLI file skips v11)",
    [
      {
        file: TAURI,
        from: "      const attempt = dbExecute(this.invoke, DELETED_MEMORY_NODES_DDL, []);\n",
        to: "      const attempt = Promise.resolve(DELETED_MEMORY_NODES_DDL);\n",
      },
    ],
    "on a file the CLI already migrated past the desktop's v11 (user_version 55, no tombstone table), a desktop boot can form and delete a memory",
  ),
  tauri(
    "Tauri: a failed table ensure is cached forever",
    [
      {
        file: TAURI,
        from: "        if (this.tombstoneTable === attempt) this.tombstoneTable = null;\n",
        to: "        if (this.tombstoneTable === null) this.tombstoneTable = attempt;\n",
      },
    ],
    "a failed table ensure is not cached: the next use retries and succeeds",
  ),

  // --- Expo (mobile) ---
  expo(
    "Expo: no redactMemoryContent (delete refused, nothing redacted)",
    [
      {
        file: EXPO,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    SCENARIO,
  ),
  expo(
    "Expo: tombstone row not written",
    [
      {
        file: EXPO,
        from: "    this.db.runSync(DELETED_NODE_INSERT_SQL, [motebitId, nodeId]);\n",
        to: "",
      },
    ],
    COMPACTION,
  ),
  expo(
    "Expo: tombstone table not ensured before first use",
    [
      {
        file: EXPO,
        from: "    this.db.runSync(DELETED_MEMORY_NODES_DDL);\n",
        to: "",
      },
    ],
    "a store whose file never ran the tombstone migration still forms and deletes (table ensured before first use)",
  ),
  expo(
    "Expo: append skips the tombstone check",
    [
      {
        file: EXPO,
        from: "    const payload = storedPayloadSql(entry);\n",
        to: `    ${PLAIN}\n`,
      },
    ],
    COMPACTION,
  ),
];

await runTampers(TAMPERS, { root: ROOT });
