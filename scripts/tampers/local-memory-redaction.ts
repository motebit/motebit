/**
 * Tamper checks for "contain local memory redaction": a signed local
 * memory delete leaves none of the node's content in the local event log.
 * Each entry removes one guard and must turn its test red.
 *
 *   - DeleteManager: the first redaction (the capability probe) removed —
 *     an unredactable store then writes the intent before refusing; the
 *     second redaction removed — an event written between the probe and
 *     the intent keeps its content; the fail-closed throw removed; the
 *     redaction moved after the certificate is signed.
 *   - The shared rule (event-log deleted-memory.ts): the
 *     memory_consolidated branch dropped; the in-memory adapter's write-path
 *     tombstone check dropped.
 *   - Each adapter (SQLite persistence on a file, IndexedDB, Tauri, Expo):
 *     its redaction dropped (or narrowed to memory_formed only, main's
 *     shape), and its write-path tombstone check dropped.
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
const PERSISTENCE = "packages/persistence/src/index.ts";
const IDB = "packages/browser-persistence/src/event-store.ts";
const TAURI = "apps/desktop/src/tauri-storage.ts";
const EXPO = "apps/mobile/src/adapters/expo-sqlite.ts";

const SCENARIO =
  "a signed delete redacts the node's content from the event log; replay stays redacted";

const TAMPERS: TamperEntry[] = [
  // --- DeleteManager ---
  {
    name: "DeleteManager: no redaction probe before the intent record",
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
    name: "DeleteManager: no second redaction after the intent record",
    edits: [
      {
        file: PRIVACY,
        from: "    // Anything appended between the probe and the intent record.\n    await this.redactEventContent(nodeId);\n",
        to: "",
      },
    ],
    pkg: "@motebit/privacy-layer",
    test: PRIVACY_TEST,
    red: `${PRIVACY_DESCRIBE} an event written between the first redaction and the intent record is redacted too`,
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
        from: "    // Anything appended between the probe and the intent record.\n    await this.redactEventContent(nodeId);\n",
        to: "",
      },
      {
        file: PRIVACY,
        from: "    // Erase the memory — bytes unrecoverable per decision 7.\n",
        to: "    await this.redactEventContent(nodeId);\n    // Erase the memory — bytes unrecoverable per decision 7.\n",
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
    test: "src/__tests__/deleted-memory.test.ts",
    red: "InMemoryEventStore deleted-memory redaction redactMemoryContent covers memory_consolidated as well as memory_formed",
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
    test: "src/__tests__/deleted-memory.test.ts",
    red: "InMemoryEventStore deleted-memory redaction stores an event carrying a deleted node's content redacted (append and appendWithClock)",
  },

  // --- SQLite persistence (file-backed) ---
  {
    name: "persistence: redaction narrowed to memory_formed (main's shape)",
    edits: [
      {
        file: PERSISTENCE,
        from: "        const redacted = redactPayloadForDeletedNode(row.event_type, payload, nodeId);\n        if (redacted === null) continue;\n        update.run(",
        to: '        const redacted =\n          row.event_type === "memory_formed"\n            ? redactPayloadForDeletedNode(row.event_type, payload, nodeId)\n            : null;\n        if (redacted === null) continue;\n        update.run(',
      },
    ],
    pkg: "@motebit/persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: "SqliteEventStore local memory redaction (file-backed) a signed delete redacts the node's content from the event log, durable across reopen; replay stays redacted",
  },
  {
    name: "persistence: no write-path tombstone check",
    edits: [
      {
        file: PERSISTENCE,
        from: "    return JSON.stringify(stored);\n",
        to: '    return stored === undefined ? "" : JSON.stringify(entry.payload);\n',
      },
    ],
    pkg: "@motebit/persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: "SqliteEventStore local memory redaction (file-backed) a signed delete redacts the node's content from the event log, durable across reopen; replay stays redacted",
  },

  // --- IndexedDB ---
  {
    name: "IndexedDB: no redactMemoryContent (delete refused, nothing redacted)",
    edits: [
      {
        file: IDB,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    pkg: "@motebit/browser-persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: `IdbEventStore local memory redaction ${SCENARIO}`,
  },
  {
    name: "IndexedDB: no write-path tombstone check",
    edits: [
      {
        file: IDB,
        from: "    if (memoryNodeIdsCarried(entry.event_type, entry.payload).length === 0) return entry;\n",
        to: "    if (memoryNodeIdsCarried(entry.event_type, entry.payload).length >= 0) return entry;\n",
      },
    ],
    pkg: "@motebit/browser-persistence",
    test: "src/__tests__/local-memory-redaction.test.ts",
    red: `IdbEventStore local memory redaction ${SCENARIO}`,
  },

  // --- Tauri (desktop) ---
  {
    name: "Tauri: no redactMemoryContent (delete refused, nothing redacted)",
    edits: [
      {
        file: TAURI,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    pkg: "@motebit/desktop",
    test: "src/__tests__/tauri-memory-redaction.test.ts",
    red: `TauriEventStore local memory redaction (file-backed) ${SCENARIO}`,
  },
  {
    name: "Tauri: no write-path tombstone check",
    edits: [
      {
        file: TAURI,
        from: "      if (rows.some((row) => rowDeletesNode(row, nodeId))) deleted.add(nodeId);\n",
        to: "      if (rows.length < 0) deleted.add(nodeId);\n",
      },
    ],
    pkg: "@motebit/desktop",
    test: "src/__tests__/tauri-memory-redaction.test.ts",
    red: `TauriEventStore local memory redaction (file-backed) ${SCENARIO}`,
  },

  // --- Expo (mobile) ---
  {
    name: "Expo: no redactMemoryContent (delete refused, nothing redacted)",
    edits: [
      {
        file: EXPO,
        from: "  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {",
        to: "  async redactMemoryContentRemoved(motebitId: string, nodeId: string): Promise<number> {",
      },
    ],
    pkg: "@motebit/mobile",
    test: "src/__tests__/expo-sqlite-memory-redaction.test.ts",
    red: `ExpoSqliteEventStore local memory redaction (file-backed) ${SCENARIO}`,
  },
  {
    name: "Expo: no write-path tombstone check",
    edits: [
      {
        file: EXPO,
        from: "          .some((row) => rowDeletesNode(row, nodeId)),\n",
        to: "          .some((row) => row === null),\n",
      },
    ],
    pkg: "@motebit/mobile",
    test: "src/__tests__/expo-sqlite-memory-redaction.test.ts",
    red: `ExpoSqliteEventStore local memory redaction (file-backed) ${SCENARIO}`,
  },
];

await runTampers(TAMPERS, { root: ROOT });
