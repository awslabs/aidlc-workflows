// covers: file:tools/aidlc-devin-usage.ts

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  devinSessionsDbPath,
  formatDevinUsage,
  readDevinUsage,
} from "../../core/tools/aidlc-devin-usage.ts";

const SESSION = "current-devin-chat";
const metrics = {
  input_tokens: 228,
  output_tokens: 20,
  context_input_tokens: 12_356,
  cache_read_tokens: 12_128,
};

let project: string;
let path: string;
let db: Database | undefined;
const envKeys = ["AIDLC_DEVIN_USAGE", "AIDLC_DEVIN_SESSIONS_DB", "AIDLC_DISABLE_USAGE_TRACKING"] as const;
const original = envKeys.map((key) => process.env[key]);

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "devin usage "));
  path = join(project, "sessions.db");
  process.env.AIDLC_DEVIN_USAGE = "1";
  process.env.AIDLC_DEVIN_SESSIONS_DB = path;
  delete process.env.AIDLC_DISABLE_USAGE_TRACKING;
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(project, { force: true, recursive: true });
  envKeys.forEach((key, i) => {
    const value = original[i];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

function fixture(): Database {
  db = new Database(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, metadata TEXT);
    CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, chat_message TEXT, UNIQUE(session_id, node_id));
  `);
  db.run("INSERT INTO sessions VALUES (?, ?, 'windsurf', ?)", [
    SESSION, project, JSON.stringify({ total_acu_cost: 0, total_credit_cost: 0 }),
  ]);
  return db;
}

function insertCall(
  conn: Database,
  node: number,
  id: string,
  counters: Record<string, unknown> = metrics,
  session = SESSION,
): void {
  conn.run("INSERT INTO message_nodes VALUES (?, ?, ?)", [session, node, JSON.stringify({
    role: "assistant",
    message_id: id,
    content: "PRIVATE TRANSCRIPT",
    metadata: { generation_model: "swe-2-1-low", metrics: counters },
  })]);
}

describe("Devin local usage", () => {
  test("Linux and macOS use XDG or the home data directory", () => {
    const homeDb = join(homedir(), ".local", "share", "devin", "cli", "sessions.db");
    for (const platform of ["linux", "darwin"] as const) {
      expect(devinSessionsDbPath(platform, { XDG_DATA_HOME: project })).toBe(join(project, "devin", "cli", "sessions.db"));
      expect(devinSessionsDbPath(platform, {})).toBe(homeDb);
      expect(devinSessionsDbPath(platform, { XDG_DATA_HOME: "relative" })).toBe(homeDb);
    }
  });

  test("an explicit override must be absolute, and Windows without AppData has no default", () => {
    expect(devinSessionsDbPath("win32", { XDG_DATA_HOME: project })).toBeNull();
    for (const platform of ["darwin", "win32"] as const) {
      expect(devinSessionsDbPath(platform, { AIDLC_DEVIN_SESSIONS_DB: path })).toBe(path);
      expect(devinSessionsDbPath(platform, { AIDLC_DEVIN_SESSIONS_DB: "relative.db" })).toBeNull();
    }
  });

  test("Windows uses roaming AppData unless an explicit database path is supplied", () => {
    const APPDATA = String.raw`C:\Users\Example User\AppData\Roaming`;
    expect(devinSessionsDbPath("win32", { APPDATA })).toBe(String.raw`${APPDATA}\devin\cli\sessions.db`);
    expect(devinSessionsDbPath("win32", { APPDATA: "relative" })).toBeNull();
    expect(devinSessionsDbPath("win32", { APPDATA, AIDLC_DEVIN_SESSIONS_DB: path })).toBe(path);
  });

  test("opt-in and the shared kill switch take precedence over the DB", async () => {
    delete process.env.AIDLC_DEVIN_USAGE;
    expect(await readDevinUsage(project, SESSION)).toEqual({ state: "disabled" });
    process.env.AIDLC_DEVIN_USAGE = "1";
    process.env.AIDLC_DISABLE_USAGE_TRACKING = "1";
    expect(await readDevinUsage(project, SESSION)).toEqual({ state: "disabled" });
  });

  test("dedupes WAL-visible calls by exact session and message ID, preserving separate counters", async () => {
    const conn = fixture();
    conn.exec("PRAGMA journal_mode = WAL");
    insertCall(conn, 1, "parent");
    insertCall(conn, 2, "parent");
    insertCall(conn, 3, "child", {
      input_tokens: 12, output_tokens: 4, context_input_tokens: 12, cache_read_tokens: null,
    });
    insertCall(conn, 4, "same-counters-but-different-call", {
      input_tokens: 12, output_tokens: 4, context_input_tokens: 12, cache_read_tokens: null,
    });
    insertCall(conn, 1, "parent", { input_tokens: 9999, output_tokens: 9999 }, "another-session");
    const usage = await readDevinUsage(project, SESSION);
    expect(usage).toEqual({
      state: "available", input: 252, output: 28, contextInput: 12_380,
      cacheRead: 12_128, cacheCreation: null, acu: null, credits: null,
    });
    const visible = formatDevinUsage(usage);
    expect(visible).toContain("252 uncached input, 28 output, 12,380 context input, 12,128 cache read");
    expect(visible).toContain("ACU usage unavailable");
    expect(visible).not.toMatch(/swe-2-1-low|PRIVATE TRANSCRIPT|current-devin-chat|0 ACU/);
  });

  test("never substitutes a different session, project, or unsupported backend", async () => {
    const conn = fixture();
    insertCall(conn, 1, "first");
    for (const id of [undefined, "other", "' OR 1=1; --"]) {
      expect(await readDevinUsage(project, id)).toMatchObject({ state: "unavailable" });
    }
    expect(await readDevinUsage(tmpdir(), SESSION)).toMatchObject({ state: "unavailable" });
    conn.run("UPDATE sessions SET backend_type = 'unknown'");
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable" });
  });

  test("unvalidated nonzero values stay hidden; the independently validated path preserves the denomination", async () => {
    const conn = fixture();
    insertCall(conn, 1, "first", { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 });
    expect(await readDevinUsage(project, SESSION, () => true)).toMatchObject({
      input: 0, output: 0, cacheRead: 0, cacheCreation: null, acu: null, credits: null,
    });
    conn.run("UPDATE sessions SET metadata = ?", [JSON.stringify({ total_acu_cost: 0.000125, total_credit_cost: 2 })]);
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ acu: null, credits: null });
    const usage = await readDevinUsage(project, SESSION, ({ backend, field }) => backend === "windsurf" && field === "acu");
    expect(usage).toMatchObject({ acu: 0.000125, credits: null });
    expect(formatDevinUsage(usage)).toContain("0.000125 ACU");
  });

  test("fails open for missing, locked and incompatible databases", async () => {
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable", useOverride: true });
    const conn = fixture();
    conn.exec("BEGIN EXCLUSIVE");
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("busy") });
    conn.exec("ROLLBACK; ALTER TABLE message_nodes DROP COLUMN chat_message");
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("schema") });
  });

  test("no rows yet, conflicting duplicates, and changed counter types do not produce misleading totals", async () => {
    const conn = fixture();
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable" });
    insertCall(conn, 1, "first");
    insertCall(conn, 2, "first", { ...metrics, input_tokens: 229 });
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("conflicting") });
    conn.run("DELETE FROM message_nodes WHERE node_id = 2");
    insertCall(conn, 2, "second", { ...metrics, input_tokens: true });
    expect(await readDevinUsage(project, SESSION)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("unsupported token counters") });
  });
});
