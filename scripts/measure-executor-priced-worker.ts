#!/usr/bin/env tsx
/**
 * measure-executor-priced-worker — the #923 CP1 counts (design rev 7.1, §7 Q12).
 *
 * READ-ONLY. Reads only files in this repository (no database, no network, no
 * environment), writes nothing, and prints one table per count. Every count
 * states its METHOD (the grep pattern or the line rule) and its APERTURE (the
 * files it scanned), because a count is only as wide as the set it looked at
 * (docs/doctrine/gate-repair-instructions.md, "aperture").
 *
 * These are heuristics over source text, not an AST: each count says whether
 * it is an upper bound, and prints the sites it counted so a reader can check
 * them by hand.
 *
 * Five Q12 counts need live data and are NOT measured here: the staging
 * census, the production admission rate of unpinned priced shapes, the
 * listing-less registry agents, the malformed stored listings, and the peer
 * candidates with null or absent pricing (Q12.5 and Q12.6 count only the CODE
 * sites that handle those states). The script prints the read-only SQL (or,
 * for peer pricing, the live call) an operator would run for each, written
 * from the code (task-queue.ts, task-answer.ts `settlementRowsFor`,
 * migrations.ts, task-routing.ts).
 *
 * Usage:
 *   node_modules/.bin/tsx scripts/measure-executor-priced-worker.ts
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const CELL_FILE = "services/relay/src/__tests__/executor-is-priced-worker.test.ts";
const CP1_FILES = new Set([
  CELL_FILE,
  "services/relay/src/__tests__/executor-is-priced-worker.fixtures.ts",
]);

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".claude",
  ".turbo",
  "coverage",
  "build",
  ".next",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const rel = (p: string): string => relative(ROOT, p);
const isTest = (p: string): boolean => /(__tests__|\.test\.|\.spec\.|\.probe\.)/.test(p);
const read = (p: string): string => readFileSync(p, "utf8");

function table(
  title: string,
  method: string,
  aperture: string,
  rows: Array<[string, string | number]>,
): void {
  process.stdout.write(`\n## ${title}\n`);
  process.stdout.write(`   method:   ${method}\n`);
  process.stdout.write(`   aperture: ${aperture}\n`);
  const w = Math.max(...rows.map(([k]) => k.length), 10);
  for (const [k, v] of rows) process.stdout.write(`   ${k.padEnd(w)}  ${v}\n`);
}

function sites(label: string, list: string[], max = 40): void {
  if (list.length === 0) return;
  process.stdout.write(`   ${label}:\n`);
  for (const s of list.slice(0, max)) process.stdout.write(`     - ${s}\n`);
  if (list.length > max) process.stdout.write(`     … ${list.length - max} more\n`);
}

// ---------------------------------------------------------------------------
// Q12.1 — the cells by shape
// ---------------------------------------------------------------------------

/**
 * Cell → shape, from the design's §1 shape table and §5.1 cell list. A cell
 * that exercises more than one shape lists each. "doors" are the §1 door
 * table's self-execution doors (D4…D11), which act on the A0/C shapes.
 */
const SHAPE_OF_CELL: Record<number, string[]> = {
  1: ["A0"],
  2: ["A1"],
  3: ["B"],
  4: ["C"],
  5: ["A0", "C"],
  6: ["A0 (federated)"],
  7: ["census"],
  8: ["A0", "A1", "B", "C", "pinned"],
  9: ["A0"],
  10: ["A0"],
  11: ["A0"],
  12: ["A0 doors (D4, D7, D8)"],
  13: ["pinned (client PR 0)"],
  14: ["P"],
  15: ["multi-hop"],
  16: ["A0 doors (D10)"],
  17: ["A0 doors (D9)"],
  18: ["C"],
  19: ["A0"],
  20: ["A0", "E (listing-less)"],
  21: ["pinned (molecule-runner)"],
  22: ["F"],
  23: ["A0"],
  24: ["pinned (client PR 0)"],
  25: ["A1"],
  26: ["A0"],
  27: ["A0 doors (D11)"],
  28: ["C0"],
  29: ["A0", "C", "B"],
  30: ["A0", "A0 (federated)"],
  31: ["A0"],
  32: ["A0"],
  33: ["A0"],
  34: ["A0"],
  35: ["A1"],
  42: ["A0 (federated)"],
  43: ["multi-hop", "E (malformed)"],
};

function countCells(): void {
  const src = read(join(ROOT, CELL_FILE));
  type Reg = { cell: number; kind: "it.fails" | "it" | "deferred"; pr: string };
  const regs: Reg[] = [];
  // A title may be double- or single-quoted (prettier single-quotes a title
  // that contains a double quote, e.g. cell 16).
  const re = /(knownDefect|it\.todo|\bit)\(\s*["'`]\[cell (\d+)[^\]]*\]\[([^\]]+)\]/g;
  for (const m of src.matchAll(re)) {
    const kind = m[1] === "knownDefect" ? "it.fails" : m[1] === "it.todo" ? "deferred" : "it";
    regs.push({ cell: Number(m[2]), kind, pr: m[3]! });
  }
  const byShape = new Map<
    string,
    { cells: Set<number>; fails: number; it: number; deferred: number }
  >();
  for (const r of regs) {
    for (const shape of SHAPE_OF_CELL[r.cell] ?? ["UNMAPPED"]) {
      const s = byShape.get(shape) ?? { cells: new Set(), fails: 0, it: 0, deferred: 0 };
      s.cells.add(r.cell);
      if (r.kind === "it.fails") s.fails++;
      else if (r.kind === "it") s.it++;
      else s.deferred++;
      byShape.set(shape, s);
    }
  }
  const rows: Array<[string, string]> = [...byShape.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([shape, s]) => [
      shape,
      `cells ${s.cells.size} [${[...s.cells].sort((a, b) => a - b).join(", ")}]; registrations: it.fails ${s.fails}, it ${s.it}, deferred ${s.deferred}`,
    ]);
  const distinct = new Set(regs.map((r) => r.cell));
  rows.push([
    "TOTAL",
    `${distinct.size} cells, ${regs.length} registrations (a cell may span shapes)`,
  ]);
  const byPr = new Map<string, number>();
  for (const r of regs) byPr.set(r.pr, (byPr.get(r.pr) ?? 0) + 1);
  for (const [pr, n] of [...byPr.entries()].sort())
    rows.push([`fixing PR [${pr}]`, `${n} registrations`]);
  table(
    "Q12.1 The cells by shape",
    `regex ${re.source} over the cell titles; shape from the declared SHAPE_OF_CELL table (design §1, §5.1)`,
    CELL_FILE,
    rows,
  );
}

// ---------------------------------------------------------------------------
// Q12.2 — tests that rely on Phase 2, D8 or the route record
// ---------------------------------------------------------------------------

function countReliantTests(): void {
  const dir = join(ROOT, "services/relay/src/__tests__");
  const files = walk(dir).filter((p) => !CP1_FILES.has(rel(p)));
  // An UNPINNED submission: a POST to /agent/<x>/task (not /task/<id>) in a file.
  const submits = /\/agent\/\$\{[^}]+\}\/task[`"]/;
  // Phase 2 (D4): the path agent's own socket is asserted to receive the task.
  const phase2 = (s: string) =>
    submits.test(s) &&
    /task_request/.test(s) &&
    /(connections\.set\(|fakeSocket\(|\/ws\/sync\/)/.test(s);
  // D8: the submission response's incidental dispatch token is read.
  const d8 = (s: string) =>
    /(\.dispatch_token\b|\["dispatch_token"\]|dispatch_token\s*[!)?])/.test(s);
  // Route record (D11): a result POSTed through the answer door, in a file
  // that also submits — an upper bound on tests whose answer is accepted on
  // the path agent's admission route.
  const routeRecord = (s: string) => submits.test(s) && /\/task\/\$\{[^}]+\}\/result/.test(s);
  const hits = {
    phase2: [] as string[],
    d8: [] as string[],
    route: [] as string[],
    any: new Set<string>(),
  };
  for (const p of files) {
    const s = read(p);
    if (phase2(s)) (hits.phase2.push(rel(p)), hits.any.add(rel(p)));
    if (d8(s)) (hits.d8.push(rel(p)), hits.any.add(rel(p)));
    if (routeRecord(s)) (hits.route.push(rel(p)), hits.any.add(rel(p)));
  }
  table(
    "Q12.2 Tests that rely on Phase 2, D8 or the route record (UPPER BOUND, file level)",
    "Phase 2: file submits to /agent/${x}/task AND mentions task_request AND installs a socket (connections.set | fakeSocket | /ws/sync/); " +
      "D8: file reads dispatch_token off a response; route record: file submits AND POSTs /task/${id}/result",
    `${files.length} files in services/relay/src/__tests__ (CP1's own files excluded; other packages' tests use mocked relays and are not scanned)`,
    [
      ["Phase 2 (D4) candidate files", hits.phase2.length],
      ["D8 candidate files", hits.d8.length],
      ["route-record (D11) candidate files", hits.route.length],
      ["distinct files, any of the three", hits.any.size],
    ],
  );
  sites("Phase 2", hits.phase2);
  sites("D8", hits.d8);
  sites("route record", hits.route);
}

// ---------------------------------------------------------------------------
// Q12.3 — cap-less callers
// ---------------------------------------------------------------------------

function countCapless(): void {
  const files = walk(ROOT).filter(
    (p) => !isTest(rel(p)) && /^(apps|packages|services)\//.test(rel(p)),
  );
  // Shape 1 — a direct URL: the line builds `/agent/${x}/task` (closing quote
  // or backtick next, so a GET poll of `/task/${id}` never matches), with a
  // POST marker (`method: "POST"` or `requestJson("POST"`) in the window.
  const submitPath = /\/agent\/\$\{[^}]+\}\/task(?=[`"'])/;
  const postMarker = /method:\s*["']POST["']|requestJson\(\s*["']POST["']/;
  const ABOVE = 60;
  const BELOW = 40;
  // Shape 2 — a call of the relay client's `submitTask(…)` method (its body
  // is the call's second argument, read from the call's next 12 lines).
  const clientCall = /\.submitTask\(/;
  const CALL_LINES = 12;
  const caps = /required_capabilities|requiredCapabilities/;
  const direct: string[] = [];
  const passThrough: string[] = [];
  const calls: string[] = [];
  const capless: string[] = [];
  for (const p of files) {
    const lines = read(p).split("\n");
    lines.forEach((line, i) => {
      const site = `${rel(p)}:${i + 1}`;
      if (submitPath.test(line)) {
        const window = lines.slice(Math.max(0, i - ABOVE), i + BELOW).join("\n");
        if (!postMarker.test(window)) return;
        // A client method that forwards its caller's body unchanged decides
        // nothing itself: its callers are counted as shape 2.
        if (/jsonBody:\s*request\b/.test(window)) {
          passThrough.push(site);
          return;
        }
        direct.push(site);
        if (!caps.test(window)) capless.push(site);
        return;
      }
      if (clientCall.test(line)) {
        calls.push(site);
        if (!caps.test(lines.slice(i, i + CALL_LINES).join("\n"))) capless.push(site);
      }
    });
  }
  table(
    "Q12.3 Cap-less callers (LOWER BOUND: production submission sites with no capability field nearby)",
    'shape 1: a line building /agent/${x}/task (quote or backtick next) with `method: "POST"` or `requestJson("POST"` ' +
      `within ${ABOVE} lines above / ${BELOW} below; a site whose body is \`jsonBody: request\` is a pass-through, not a decision. ` +
      `shape 2: a \`.submitTask(\` call (the relay client), its body read from the next ${CALL_LINES} lines. ` +
      "cap-less = no `required_capabilities`/`requiredCapabilities` in that window (a conditional assignment counts as present). " +
      "NOT scanned (why this is a lower bound): a URL built from a variable or helper other than these, a wrapper other than " +
      "`submitTask`, a body assembled outside the window, and non-TypeScript callers",
    `${files.length} non-test .ts/.tsx files under apps/, packages/, services/`,
    [
      ["shape 1: direct POST submission sites", direct.length],
      ["shape 1: client pass-through sites (not counted as callers)", passThrough.length],
      ["shape 2: relay-client submitTask( call sites", calls.length],
      ["submission sites that decide a body (1 + 2)", direct.length + calls.length],
      ["of which cap-less (no capability field in window)", capless.length],
    ],
  );
  sites("shape 1 direct", direct);
  sites("shape 1 pass-through", passThrough);
  sites("shape 2 submitTask( calls", calls);
  sites("cap-less", capless);
}

// ---------------------------------------------------------------------------
// Q12.4 — presenter uses
// ---------------------------------------------------------------------------

function countPresenter(): void {
  const files = walk(ROOT).filter(
    (p) => /^(apps|packages|services)\//.test(rel(p)) && !CP1_FILES.has(rel(p)),
  );
  const re = /presenter\s*[:=]\s*["']submitter["']/;
  const prod: string[] = [];
  const tests: string[] = [];
  const readers: string[] = [];
  for (const p of files) {
    read(p)
      .split("\n")
      .forEach((line, i) => {
        const site = `${rel(p)}:${i + 1}`;
        if (re.test(line)) (isTest(rel(p)) ? tests : prod).push(site);
        else if (!isTest(rel(p)) && /\bbody\.presenter\b/.test(line)) readers.push(site);
      });
  }
  table(
    "Q12.4 `presenter` uses",
    `regex ${re.source} (a writer of presenter:"submitter"); relay readers: \\bbody\\.presenter\\b`,
    `${files.length} .ts/.tsx files under apps/, packages/, services/ (CP1's own files excluded)`,
    [
      ['presenter:"submitter" writers, production', prod.length],
      ['presenter:"submitter" writers, tests', tests.length],
      ["body.presenter readers, production", readers.length],
    ],
  );
  sites("production writers", prod);
  sites("test writers", tests);
  sites("readers", readers);
}

// ---------------------------------------------------------------------------
// Q12.5 — listing-less and malformed stored-listing handling sites
// ---------------------------------------------------------------------------

function countListingSites(): void {
  const files = walk(join(ROOT, "services/relay/src")).filter((p) => !isTest(rel(p)));
  const reader = /FROM relay_service_listings/;
  const rows: string[] = [];
  let malformed = 0;
  let listingLess = 0;
  for (const p of files) {
    const lines = read(p).split("\n");
    lines.forEach((line, i) => {
      if (!reader.test(line)) return;
      const after = lines.slice(i, i + 40).join("\n");
      const readsPricing =
        /\bpricing\b/.test(lines.slice(Math.max(0, i - 4), i + 2).join("\n")) ||
        /SELECT \*|l\.\*/.test(line + (lines[i - 1] ?? ""));
      const m = /JSON\.parse\([^)]*pricing/.test(after) && /catch/.test(after);
      const l = /if \(!row\)|row == null|\?\? null|\?\? \[\]|return 0;/.test(after);
      if (m) malformed++;
      if (l) listingLess++;
      rows.push(
        `${rel(p)}:${i + 1}  reads pricing: ${readsPricing ? "yes" : "no"}; malformed handled (parse+catch within 40 lines): ${m ? "yes" : "no"}; listing-less handled (row-absent/?? fallback within 40 lines): ${l ? "yes" : "no"}`,
      );
    });
  }
  table(
    "Q12.5 Listing-less and malformed stored-listing handling sites (relay)",
    "every line containing `FROM relay_service_listings`; malformed = JSON.parse(…pricing…) and a catch within the next 40 lines; " +
      "listing-less = `if (!row)` / `row == null` / `?? null` / `?? []` / `return 0;` within the next 40 lines",
    `${files.length} non-test .ts files under services/relay/src`,
    [
      ["relay_service_listings read sites", rows.length],
      ["with a malformed-listing handler", malformed],
      ["with a listing-less fallback", listingLess],
    ],
  );
  sites("sites", rows);
}

// ---------------------------------------------------------------------------
// Q12.6 — peer-candidate null-pricing sites
// ---------------------------------------------------------------------------

function countPeerNullPricing(): void {
  const files = walk(join(ROOT, "services/relay/src")).filter((p) => !isTest(rel(p)));
  const patterns: Array<[string, RegExp]> = [
    ["null → [] conversion (pricing ?? [])", /pricing\s*\?\?\s*\[\]/],
    [
      "peer emits null (listingByAgent…?? null)",
      /pricing:\s*listingByAgent\.get\([^)]*\)\s*\?\?\s*null/,
    ],
    ["reader of listing.pricing via .find (unguarded on null)", /listing\??\.pricing\.find\(/],
    ["reader of listing.pricing via ?.find (guarded)", /listing\??\.pricing\?\.find\(/],
    ["malformed peer listing skipped → null", /Malformed listing — skip/],
  ];
  const found = new Map<string, string[]>(patterns.map(([k]) => [k, []]));
  for (const p of files) {
    read(p)
      .split("\n")
      .forEach((line, i) => {
        for (const [k, re] of patterns) if (re.test(line)) found.get(k)!.push(`${rel(p)}:${i + 1}`);
      });
  }
  table(
    "Q12.6 Peer-candidate null-pricing sites (relay)",
    patterns.map(([k, re]) => `${k}: /${re.source}/`).join("; "),
    `${files.length} non-test .ts files under services/relay/src`,
    patterns.map(([k]) => [k, found.get(k)!.length]),
  );
  for (const [k] of patterns) sites(k, found.get(k)!);
}

// ---------------------------------------------------------------------------
// Not measured — live data
// ---------------------------------------------------------------------------

function notMeasured(): void {
  process.stdout.write(`
## Q12.7 Staging census of unpinned priced queue entries
   NOT MEASURED: needs operator read-only query.
   Predicate (design §4.6): no pinned_executor; price_snapshot > 0; settlement_mode != 'p2p';
   no expired_unclaimed; no settlement row (task-answer.ts settlementRowsFor: relay_settlements
   OR relay_federation_settlements). The queue entry is task_json (task-queue.ts). PR 3a-0's
   census parses task_json with the relay's own deserializer and is canonical; this SQL is the
   operator's approximation, run against a READ-ONLY open of the staging database:

     SELECT q.task_id, q.status
       FROM relay_task_queue q
      WHERE json_extract(q.task_json, '$.pinned_executor') IS NULL
        AND COALESCE(json_extract(q.task_json, '$.price_snapshot'), 0) > 0
        AND COALESCE(json_extract(q.task_json, '$.settlement_mode'), 'relay') != 'p2p'
        AND json_extract(q.task_json, '$.expired_unclaimed') IS NULL
        AND NOT EXISTS (SELECT 1 FROM relay_settlements s WHERE s.task_id = q.task_id)
        AND NOT EXISTS (SELECT 1 FROM relay_federation_settlements f WHERE f.task_id = q.task_id);

## Q12.8 Production admission rate of unpinned priced shapes
   NOT MEASURED: needs operator read-only query.
   Every priced relay-custody admission opens exactly one relay_allocations row
   (tasks.ts openAllocation, allocation_id 'x402-<task_id>'); the pin lives only in the queue
   entry's task_json, which the queue sweeps, so the pin is knowable only while the entry is
   still queued. Read-only, over a window (here 30 days):

     -- denominator: priced relay-custody admissions in the window
     SELECT COUNT(*) AS priced_admissions
       FROM relay_allocations
      WHERE created_at > (strftime('%s','now','-30 days') * 1000);

     -- numerator, where still readable: of those, unpinned (pin unknown once swept)
     SELECT COUNT(*) AS priced_still_queued,
            SUM(json_extract(q.task_json, '$.pinned_executor') IS NULL) AS unpinned_priced,
            SUM(q.submitter_id IS NULL
                AND json_extract(q.task_json, '$.pinned_executor') IS NULL) AS shape_b_no_submitter,
            SUM(q.submitter_id = json_extract(q.task_json, '$.task.motebit_id')
                AND json_extract(q.task_json, '$.pinned_executor') IS NULL) AS shape_a1_self_path
       FROM relay_allocations a
       JOIN relay_task_queue q ON q.task_id = a.task_id
      WHERE a.created_at > (strftime('%s','now','-30 days') * 1000)
        AND COALESCE(json_extract(q.task_json, '$.settlement_mode'), 'relay') != 'p2p';

   The design's rejected-alternative trigger (§4.6, "admission freeze") is a non-trivial value of
   unpinned_priced / priced_admissions.

## Q12.9 Listing-less registry agents (DATA; Q12.5 counts only the code sites)
   NOT MEASURED: needs operator read-only query. Design §4.7: "CP1 counts listing-less agents
   first". On-shelf, unrevoked registry agents with no relay_service_listings row at all, and of
   those, the ones that register a capability (each reads as free: tasks.ts getListingUnitCost
   returns 0 with no row, and Phase 3 can pick it through the registry):

     SELECT COUNT(*) AS listing_less,
            SUM(json_array_length(r.capabilities) > 0) AS listing_less_with_caps
       FROM agent_registry r
      WHERE r.delisted_at IS NULL
        AND (r.revoked IS NULL OR r.revoked = 0)
        AND NOT EXISTS (SELECT 1 FROM relay_service_listings l WHERE l.motebit_id = r.motebit_id);

## Q12.10 Malformed stored listings (DATA; Q12.5 counts only the code sites)
   NOT MEASURED: needs operator read-only query. Malformed = pricing not valid JSON, not a JSON
   array, or holding a non-object element (e.g. [null, {...}], which the write path accepts at
   listings.ts:70-79 and getListingUnitCost reads as 0). CASE keeps json_each off invalid JSON:

     SELECT CASE
              WHEN NOT json_valid(l.pricing) THEN 'not_json'
              WHEN json_type(l.pricing) != 'array' THEN 'not_array'
              WHEN EXISTS (SELECT 1 FROM json_each(l.pricing) e WHERE e.type != 'object')
                THEN 'non_object_element'
              ELSE 'well_formed'
            END AS shape,
            COUNT(*) AS listings,
            COUNT(DISTINCT l.motebit_id) AS agents
       FROM relay_service_listings l
      GROUP BY shape;

   The relay prices from each agent's LATEST row (ORDER BY updated_at DESC LIMIT 1); an operator
   who wants only the rows that decide a price adds
     WHERE l.updated_at = (SELECT MAX(updated_at) FROM relay_service_listings x
                            WHERE x.motebit_id = l.motebit_id).

## Q12.11 Peer candidates with null or absent pricing (DATA; Q12.6 counts only the code sites)
   NOT MEASURED: needs a live, signed federation discover call to every active peer
   (POST <peer>/federation/v1/discover, as task-routing.ts fetchFederatedCandidates sends it),
   counting returned agents whose pricing is null or whose pricing key is absent. No SQL reads
   it: the origin stores nothing per peer candidate. The list of peers to ask is read-only:

     SELECT peer_relay_id, endpoint_url FROM relay_peers WHERE state = 'active';

   The design (Appendix) records that prod has no external peers today (#888 note in tasks.ts).
`);
}

process.stdout.write(
  "# #923 CP1 counts (design rev 7.1, §7 Q12) — read-only, repository text only\n",
);
countCells();
countReliantTests();
countCapless();
countPresenter();
countListingSites();
countPeerNullPricing();
notMeasured();
