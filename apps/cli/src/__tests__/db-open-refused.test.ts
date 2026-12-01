// --- A database the CLI refuses to open is reported, and the CLI exits non-zero ---
//
// `@motebit/persistence` fails closed (shared-database integrity, increment
// 0): an unsafe open is a typed DatabaseOpenError, never a sql.js fallback
// that rewrites the shared `motebit.db`. Every command lets that error reach
// main()'s handler (`databaseOpenFailureText`), and `motebit doctor` checks
// the REAL database and fails with the cause and the exact repair.
//
// The database here is the S3 shape built from production SQL: the CLI's own
// schema, then `events.device_id` removed — what a desktop-first file looks
// like to the CLI.

import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "motebit-cli-db-refused-"));
const savedConfigDir = process.env["MOTEBIT_CONFIG_DIR"];
const savedDbPath = process.env["MOTEBIT_DB_PATH"];
process.env["MOTEBIT_CONFIG_DIR"] = tmpDir;
const DB = path.join(tmpDir, "motebit.db");
process.env["MOTEBIT_DB_PATH"] = DB;

import { createMotebitDatabase, DatabaseOpenError } from "@motebit/persistence";
import type { CliConfig } from "../args.js";

const ID = "did:motebit:db-refused";

class Exit extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

function makeS3Database(): void {
  const db = createMotebitDatabase(DB);
  db.db.exec("ALTER TABLE events DROP COLUMN device_id");
  db.close();
}

beforeEach(() => {
  for (const f of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, f), { recursive: true });
  vi.restoreAllMocks();
});

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env["MOTEBIT_CONFIG_DIR"];
  else process.env["MOTEBIT_CONFIG_DIR"] = savedConfigDir;
  if (savedDbPath === undefined) delete process.env["MOTEBIT_DB_PATH"];
  else process.env["MOTEBIT_DB_PATH"] = savedDbPath;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a refused database open is reported and exits non-zero", () => {
  it("motebit doctor fails the Database check with the cause and the repair", async () => {
    makeS3Database();
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Exit(typeof code === "number" ? code : undefined);
    });
    const { handleDoctor } = await import("../subcommands/doctor.js");

    const err = await handleDoctor().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Exit);
    expect((err as Exit).code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("Database");
    expect(text).toContain("schema_failed");
    expect(text).toContain("device_id");
    expect(text).toContain("ALTER TABLE events ADD COLUMN device_id TEXT");
  });

  it("motebit credentials refuses instead of listing relay-only credentials", async () => {
    makeS3Database();
    fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify({ motebit_id: ID }));
    vi.stubEnv("MOTEBIT_SYNC_URL", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { handleCredentials } = await import("../subcommands/credentials.js");
    const err = await handleCredentials({ json: true } as CliConfig).catch((e: unknown) => e);
    vi.unstubAllEnvs();
    expect(err).toBeInstanceOf(DatabaseOpenError);
    expect((err as DatabaseOpenError).kind).toBe("schema_failed");
  });

  it("motebit credentials on a fresh machine (no database file) still lists, and creates no file", async () => {
    fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify({ motebit_id: ID }));
    vi.stubEnv("MOTEBIT_SYNC_URL", "");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const { handleCredentials } = await import("../subcommands/credentials.js");
    await handleCredentials({ json: true } as CliConfig);
    vi.unstubAllEnvs();
    expect(out.join("\n")).toContain('"credentials": []');
    expect(fs.existsSync(DB)).toBe(false);
  });

  it("motebit grant list refuses instead of showing the spend as 0", async () => {
    makeS3Database();
    const stored = await writeStoredGrant();
    const { handleGrantList } = await import("../subcommands/grant.js");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const err = await handleGrantList().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseOpenError);
    expect((err as DatabaseOpenError).kind).toBe("schema_failed");
    expect(out.join("\n")).not.toContain(stored.grant.grant_id);
  });

  it("motebit grant list on a fresh machine (no database file) lists the grant and creates no file", async () => {
    const stored = await writeStoredGrant();
    const { handleGrantList } = await import("../subcommands/grant.js");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    await handleGrantList();
    expect(out.join("\n")).toContain(stored.grant.grant_id);
    expect(fs.existsSync(DB)).toBe(false);
  });

  async function writeStoredGrant(): Promise<
    Awaited<ReturnType<typeof import("../subcommands/grant.js").mintGrantWithSchedule>>
  > {
    const { generateKeypair, bytesToHex } = await import("@motebit/encryption");
    const kp = await generateKeypair();
    const { mintGrantWithSchedule } = await import("../subcommands/grant.js");
    const stored = await mintGrantWithSchedule({
      motebitId: ID,
      publicKeyHex: bytesToHex(kp.publicKey),
      privateKey: kp.privateKey,
      scope: "pay_invoice",
      subject: "billing:vendor=acme",
      ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: 5_000_000 },
      cadenceMs: 86_400_000,
      days: 7,
      now: Date.now(),
    });
    fs.mkdirSync(path.join(tmpDir, "grants"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "grants", `${stored.grant.grant_id}.json`),
      JSON.stringify(stored),
    );
    return stored;
  }

  it("every other command's open reaches main()'s handler as a clean message", async () => {
    makeS3Database();
    const { openMotebitDatabase } = await import("@motebit/persistence");
    const { databaseOpenFailureText } = await import("../database-open.js");
    const err = await openMotebitDatabase(DB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseOpenError);
    const text = databaseOpenFailureText(err);
    expect(text).toMatch(/^Error: The database at .* schema could not be prepared/);
    expect(text).toContain("ALTER TABLE events ADD COLUMN device_id TEXT");
    expect(databaseOpenFailureText(new Error("other"))).toBeNull();
  });
});
