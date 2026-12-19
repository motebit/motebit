/**
 * #923 PR 3a-0 fixtures: a relay database FILE seeded through the relay's own
 * queue serializer, and the census's read-only open loaded from `scripts/`.
 *
 * The database is the real relay schema (`createTestRelay` with a file path,
 * closed before the census reads it). Entries are written with
 * `TaskQueue.set`; an answer is written as the tests of #890 write one (a raw
 * UPDATE that steps `answer_version`, which the table triggers admit), and a
 * settlement row only for the receipt its entry claims.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DatabaseDriver } from "@motebit/persistence";
import { AgentTaskStatus, asMotebitId } from "@motebit/sdk";
import type { TaskQueueEntry } from "../tasks.js";
import { TaskQueue } from "../task-queue.js";
import { createTestRelay } from "./test-helpers.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** `scripts/straddle-census-open.ts`, loaded at run time: it lives outside `src/` (rootDir). */
export async function loadReadOnlyOpen(): Promise<(path: string) => DatabaseDriver> {
  const url = pathToFileURL(join(HERE, "..", "..", "scripts", "straddle-census-open.ts")).href;
  const mod = (await import(url)) as { openRelayDbReadOnly: (path: string) => DatabaseDriver };
  return mod.openRelayDbReadOnly;
}

/** The built census the image runs (`node dist/scripts/straddle-census.js`). */
export const DIST_CENSUS = join(HERE, "..", "..", "dist", "scripts", "straddle-census.js");

/** A fresh directory for one test's database files; removed by the returned cleanup. */
export function tempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `straddle-${prefix}-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const PRICE = 500_000; // 0.50 USDC in micro-units

type Shape = Partial<TaskQueueEntry> & { status?: AgentTaskStatus };

/** A queue entry: unpinned, priced, relay-custody, Pending, unless `shape` says otherwise. */
export function entry(taskId: string, shape: Shape): TaskQueueEntry {
  const { status, ...rest } = shape;
  return {
    task: {
      task_id: taskId,
      motebit_id: asMotebitId("straddle-path-agent"),
      prompt: `straddle ${taskId}`,
      submitted_at: Date.now(),
      submitted_by: "straddle-submitter",
      status: status ?? AgentTaskStatus.Pending,
    },
    expiresAt: Date.now() + 10 * 60_000,
    submitted_by: "straddle-submitter",
    settlement_mode: "relay",
    price_snapshot: PRICE,
    ...rest,
  };
}

/** Write `taskId`'s answer (`receipt`, terminal status, settlement claim) as an answer write does. */
function answer(db: DatabaseDriver, taskId: string, signature: string): void {
  const receipt = { task_id: taskId, status: "completed", signature };
  db.prepare(
    `UPDATE relay_task_queue SET receipt = ?, status = 'completed',
       task_json = json_set(json_set(task_json, '$.task.status', 'completed'), '$.settling', ?),
       answer_version = answer_version + 1
     WHERE task_id = ?`,
  ).run(JSON.stringify(receipt), signature, taskId);
}

function settlementRow(db: DatabaseDriver, taskId: string, signature: string): void {
  db.prepare(
    `INSERT INTO relay_settlements (settlement_id, allocation_id, task_id, motebit_id, receipt_hash,
       amount_settled, platform_fee, status, settled_at, receipt_signature)
     VALUES (?, ?, ?, 'straddle-worker', 'h', ?, 0, 'completed', ?, ?)`,
  ).run(`set-${taskId}`, `alloc-${taskId}`, taskId, PRICE, Date.now(), signature);
}

/** A settlement row in the OTHER settlement table (`settlementRowsFor` reads both). */
function federationSettlementRow(db: DatabaseDriver, taskId: string, signature: string): void {
  db.prepare(
    `INSERT INTO relay_federation_settlements (settlement_id, task_id, upstream_relay_id,
       downstream_relay_id, gross_amount, fee_amount, net_amount, fee_rate, settled_at,
       receipt_hash, receipt_signature)
     VALUES (?, ?, 'straddle-upstream', NULL, ?, 0, ?, 0.05, ?, 'h', ?)`,
  ).run(`fset-${taskId}`, taskId, PRICE, PRICE, Date.now(), signature);
}

/**
 * What cell 7 expects the census to count: unpinned + priced + relay, no
 * settlement row (in census order, by task id). c5 and c6 are the edges of
 * the "unpinned" and "not P2P" clauses: an empty-string pin is no pin
 * (`pinOf`), and an entry with no `settlement_mode` is relay-custody.
 */
export const COUNTED = [
  { task_id: "c1-pending", state: "pending" },
  { task_id: "c2-claimed-renewing", state: "claimed-renewing" },
  { task_id: "c3-claimed-undetermined", state: "claimed-undetermined" },
  { task_id: "c4-answered-unsettled", state: "answered-unsettled" },
  { task_id: "c5-empty-pin", state: "pending" },
  { task_id: "c6-no-settlement-mode", state: "pending" },
] as const;

/** Entries the census must NOT count, one per excluding clause. */
export const NOT_COUNTED = [
  "n1-expired-unclaimed",
  "n2-pinned",
  "n3-p2p",
  "n4-free",
  "n5-free-unpriced",
  "n6-settled",
  "n7-federation-settled",
] as const;

/**
 * Seed `db` (a relay database) with cell 7's queue: every COUNTED entry and
 * every NOT_COUNTED entry.
 */
export function seedStraddleQueue(db: DatabaseDriver): void {
  const q = new TaskQueue(db);
  const now = Date.now();
  q.set("c1-pending", entry("c1-pending", {}));
  q.set(
    "c2-claimed-renewing",
    entry("c2-claimed-renewing", {
      status: AgentTaskStatus.Claimed,
      claim_lease: {
        presenter: "ws",
        device_id: "dev-1",
        device_verified: true,
        expires_at: now + 30_000,
      },
    }),
  );
  q.set(
    "c3-claimed-undetermined",
    entry("c3-claimed-undetermined", {
      status: AgentTaskStatus.Claimed,
      claim_lease: {
        presenter: "ws",
        device_id: "dev-1",
        device_verified: true,
        expires_at: now - 60_000,
        undetermined_at: now - 30_000,
        undetermined_reason: "claimer_lost",
      },
    }),
  );
  q.set("c4-answered-unsettled", entry("c4-answered-unsettled", {}));
  answer(db, "c4-answered-unsettled", "sig-c4");
  q.set("c5-empty-pin", entry("c5-empty-pin", { pinned_executor: "" }));
  q.set("c6-no-settlement-mode", entry("c6-no-settlement-mode", { settlement_mode: undefined }));

  q.set(
    "n1-expired-unclaimed",
    entry("n1-expired-unclaimed", { expired_unclaimed: { reason: "never_claimed", since: now } }),
  );
  q.set("n2-pinned", entry("n2-pinned", { pinned_executor: "straddle-worker" }));
  q.set("n3-p2p", entry("n3-p2p", { settlement_mode: "p2p" }));
  q.set("n4-free", entry("n4-free", { price_snapshot: 0 }));
  q.set("n5-free-unpriced", entry("n5-free-unpriced", { price_snapshot: undefined }));
  q.set("n6-settled", entry("n6-settled", {}));
  answer(db, "n6-settled", "sig-n6");
  settlementRow(db, "n6-settled", "sig-n6");
  q.set("n7-federation-settled", entry("n7-federation-settled", {}));
  answer(db, "n7-federation-settled", "sig-n7");
  federationSettlementRow(db, "n7-federation-settled", "sig-n7");
}

/**
 * A closed relay database file at `path`, seeded with cell 7's queue (or left
 * with an empty queue when `seed` is false).
 */
export async function seededRelayDbFile(path: string, seed = true): Promise<void> {
  const relay = await createTestRelay({ dbPath: path });
  try {
    if (seed) seedStraddleQueue(relay.moteDb.db);
  } finally {
    await relay.close();
  }
}
