import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { validSessionId } from "./aidlc-record-core.ts";
import { usageTrackingDisabled } from "./aidlc-usage.ts";

const MAX_NODES = 20_000;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_METADATA_BYTES = 1024 * 1024;

type Call = {
  id: string;
  model: string;
  input: number;
  output: number;
  contextInput: number | null;
  cacheRead: number | null;
  cacheCreation: number | null;
};

type Meter = "acu" | "credits";
type MeterReading = { backend: string; field: Meter; value: number };
type MeterValidation = (reading: MeterReading) => boolean;

// No commercial backend has reconciled a nonzero value with an independent meter yet.
const independentlyValidated: MeterValidation = () => false;

type DevinUsage =
  | { state: "disabled" }
  | { state: "unavailable"; reason: string; useOverride?: boolean }
  | {
    state: "available";
    input: number;
    output: number;
    contextInput: number | null;
    cacheRead: number | null;
    cacheCreation: number | null;
    acu: number | null;
    credits: number | null;
  };

const TARGET = `SELECT working_directory AS workspace, backend_type AS backend,
  CASE WHEN length(CAST(metadata AS BLOB)) <= ${MAX_SESSION_METADATA_BYTES}
    AND json_type(metadata, '$.total_acu_cost') IN ('integer', 'real')
    THEN json_extract(metadata, '$.total_acu_cost') END AS acu,
  CASE WHEN length(CAST(metadata AS BLOB)) <= ${MAX_SESSION_METADATA_BYTES}
    AND json_type(metadata, '$.total_credit_cost') IN ('integer', 'real')
    THEN json_extract(metadata, '$.total_credit_cost') END AS credits
  FROM sessions WHERE id = ? LIMIT 2`;
const NODE_BUDGET = `SELECT count(*) AS nodes, total(bytes) AS bytes FROM (
  SELECT octet_length(chat_message) AS bytes
  FROM message_nodes WHERE session_id = ? LIMIT ${MAX_NODES + 1}
)`;
function counter(key: string): string {
  const path = `'$.metadata.metrics.${key}'`;
  return `CASE coalesce(json_type(chat_message, ${path}), 'null')
    WHEN 'integer' THEN json_extract(chat_message, ${path})
    WHEN 'null' THEN NULL ELSE -1 END`;
}

const CALLS = `SELECT
  CASE WHEN json_type(chat_message, '$.message_id') = 'text'
    THEN substr(json_extract(chat_message, '$.message_id'), 1, 257) END AS id,
  CASE WHEN json_type(chat_message, '$.metadata.generation_model') = 'text'
    THEN substr(json_extract(chat_message, '$.metadata.generation_model'), 1, 257) END AS model,
  ${counter("input_tokens")} AS input,
  ${counter("output_tokens")} AS output,
  ${counter("context_input_tokens")} AS contextInput,
  ${counter("cache_read_tokens")} AS cacheRead,
  ${counter("cache_creation_tokens")} AS cacheCreation
FROM message_nodes WHERE session_id = ?
  AND json_extract(chat_message, '$.role') = 'assistant'
  AND coalesce(json_type(chat_message, '$.metadata.metrics'), 'null') <> 'null'`;

export function devinUsageEnabled(projectDir: string): boolean {
  return process.env.AIDLC_DEVIN_USAGE === "1" && !usageTrackingDisabled(projectDir);
}

export function devinSessionsDbPath(
  platform = process.platform,
  env = process.env,
): string | null {
  const explicit = env.AIDLC_DEVIN_SESSIONS_DB;
  if (explicit !== undefined) return isAbsolute(explicit) ? explicit : null;
  if (platform === "win32") {
    const appData = env.APPDATA;
    return appData && win32.isAbsolute(appData) ? win32.join(appData, "devin", "cli", "sessions.db") : null;
  }
  if (platform !== "linux" && platform !== "darwin") return null;
  const xdg = env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share"), "devin", "cli", "sessions.db");
}

function unavailable(reason: string, useOverride = false): DevinUsage {
  return { state: "unavailable", reason, useOverride };
}

function token(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validCall(call: Call): boolean {
  return typeof call.id === "string" && call.id.length > 0 && call.id.length <= 256 &&
    typeof call.model === "string" && call.model.length > 0 && call.model.length <= 256 &&
    token(call.input) && token(call.output) &&
    [call.contextInput, call.cacheRead, call.cacheCreation].every((value) => value === null || token(value));
}

function meterValue(backend: string, field: Meter, value: unknown, validated: MeterValidation): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 &&
    validated({ backend, field, value }) ? value : null;
}

function workspaceIdentity(path: string): string {
  const real = realpathSync(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export async function readDevinUsage(
  projectDir: string,
  hookSessionId: string | undefined,
  validated: MeterValidation = independentlyValidated,
): Promise<DevinUsage> {
  if (!devinUsageEnabled(projectDir)) return { state: "disabled" };
  const sessionId = validSessionId(hookSessionId);
  if (sessionId === null) return unavailable("Run this command from the current Devin CLI conversation with AI-DLC hooks enabled.");
  const path = devinSessionsDbPath();
  if (path === null) return unavailable("No local session database path is configured.", true);

  try {
    if (!statSync(path).isFile()) return unavailable("The local session database is not a regular file.", true);
    const { Database } = await import("bun:sqlite");
    const db = new Database(path, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 100; PRAGMA trusted_schema = OFF; BEGIN");
      // A LIMIT cannot bound a scan for rows of a missing ID without an index.
      for (const [table, sql] of [["sessions", TARGET], ["message_nodes", NODE_BUDGET], ["message_nodes", CALLS]] as const) {
        const plan = db.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`).all(sessionId);
        if (!plan.some(({ detail }) => detail.startsWith(`SEARCH ${table} USING `))) {
          return unavailable("The local session database has an unsupported schema.");
        }
      }
      const sessions = db.query<{ workspace: string; backend: string; acu: unknown; credits: unknown }, [string]>(TARGET).all(sessionId);
      const session = sessions[0];
      if (!session) return unavailable("Devin has not recorded this conversation yet.");
      if (sessions.length !== 1 || session.backend !== "windsurf" ||
        typeof session.workspace !== "string" || !isAbsolute(session.workspace) ||
        workspaceIdentity(session.workspace) !== workspaceIdentity(projectDir)) {
        return unavailable("The local session could not be matched to this project and Devin backend.");
      }
      const budget = db.query<{ nodes: number; bytes: number }, [string]>(NODE_BUDGET).get(sessionId);
      if (!budget || budget.nodes > MAX_NODES || budget.bytes > MAX_JSON_BYTES) {
        return unavailable("This conversation exceeds the local usage read limit.");
      }
      const calls = new Map<string, Call>();
      for (const call of db.query<Call, [string]>(CALLS).iterate(sessionId)) {
        if (!validCall(call)) return unavailable("The local session database has unsupported token counters.");
        const earlier = calls.get(call.id);
        if (earlier && JSON.stringify(earlier) !== JSON.stringify(call)) {
          return unavailable("Devin recorded conflicting token counters for this conversation.");
        }
        calls.set(call.id, call);
      }
      if (!calls.size) return unavailable("Devin has not recorded token counters for this conversation yet.");
      const totals = { input: 0, output: 0, contextInput: null as number | null, cacheRead: null as number | null, cacheCreation: null as number | null };
      for (const call of calls.values()) {
        totals.input += call.input;
        totals.output += call.output;
        for (const key of ["contextInput", "cacheRead", "cacheCreation"] as const) {
          if (call[key] === null) continue;
          totals[key] = (totals[key] ?? 0) + call[key];
        }
      }
      if (!Object.values(totals).every((value) => value === null || token(value))) {
        return unavailable("The local session database has unsupported token totals.");
      }
      return {
        state: "available",
        ...totals,
        acu: meterValue(session.backend, "acu", session.acu, validated),
        credits: meterValue(session.backend, "credits", session.credits, validated),
      };
    } finally {
      db.close();
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
      return unavailable("The local session database is busy. Try again in a moment.");
    }
    if (code === "ENOENT" || code === "EACCES" || code === "SQLITE_CANTOPEN") {
      return unavailable("The local session database could not be opened.", true);
    }
    return unavailable("The local session database has an unsupported schema or cannot be read.");
  }
}

export function formatDevinUsage(usage: DevinUsage): string {
  if (usage.state === "disabled") return "Devin usage disabled.";
  if (usage.state === "unavailable") return `Devin session usage unavailable. ${usage.reason} ACU usage unavailable.`;
  const value = (n: number | null): string => n === null ? "unreported" : n.toLocaleString("en-US");
  const billing = usage.acu === null ? "ACU usage unavailable" : `${usage.acu} ACU`;
  const credits = usage.credits === null ? "" : `; ${usage.credits} credits`;
  return `Devin session tokens: ${value(usage.input)} uncached input, ${value(usage.output)} output, ` +
    `${value(usage.contextInput)} context input, ${value(usage.cacheRead)} cache read, ${value(usage.cacheCreation)} cache creation (reported counters). ` +
    `${billing}${credits}.`;
}
