// The same refused call, again and again: when a check before a tool call
// refuses the identical call with the identical reason REPEATED_REFUSAL_LIMIT
// times in a row in one chat, the agent is retrying instead of reading the
// refusal, and every retry spends tokens (#1344). The dispatcher then stops the
// turn and says so to the person (runHookModule in aidlc.ts, for Claude Code's
// guard group only).
//
// The streak is one small file per chat under the sessions folder. A call the
// checks let through, a different refusal, the stop itself, and each message
// the person writes (clearRefusalStreak, from the record-human-turn hook) start
// it over, so a refusal the agent reads and acts on never adds up, and a stop
// never lands on the agent's first try after the person answered. The most measured on
// nightly runs was three identical refusals back to back.
//
// It loads only node's own modules until there is a streak to keep: a call
// let through with no streak on disk costs one existsSync.
//
// shortcut: two calls refused at the same moment (parallel tool calls) may
// lose one count, which only stops later; take a lock if that ever matters.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { WORKSPACE_ENGINE_DIR } from "./aidlc-runtime-paths.ts";

export const REPEATED_REFUSAL_LIMIT = 5;

/** The streak folder, under the project's sessions folder (sessionsDir: aidlc/.aidlc-engine/sessions). */
const ENGINE_FOLDER = join("aidlc", WORKSPACE_ENGINE_DIR);
export const REFUSAL_STREAK_DIR = join(ENGINE_FOLDER, "sessions", "refusal-streak");

const STREAK_MAX_BYTES = 1024;
// The shape validSessionId accepts, so a host's session id never leaves the folder.
const SESSION_ID = /^[A-Za-z0-9._-]{1,180}$/;

interface Streak {
  call: string;
  count: number;
  // Set by the stop itself, for the Stop hook that may follow it (takeRefusalStop).
  stopped?: boolean;
}

// Typed by hand, so the lean path takes none of the engine's types with it.
interface RecordFiles {
  readRegularFileNoFollowOrThrow(path: string, what: string, maxBytes?: number): Buffer;
  removeRecordFileNoFollow(recordRoot: string, relativePath: string): void;
  writeRecordFileNoFollow(recordRoot: string, relativePath: string, data: string): string;
}

function recordFiles(): RecordFiles {
  return require("./aidlc-lib.ts") as RecordFiles;
}

/** The chat's streak file, relative to the project, or null for an id that could leave the folder. */
function streakFile(session: unknown): string | null {
  if (typeof session !== "string" || !SESSION_ID.test(session) || session === "." || session === "..") return null;
  return join(REFUSAL_STREAK_DIR, `${session}.json`);
}

function dropStreak(projectDir: string, rel: string): void {
  if (existsSync(join(projectDir, rel))) recordFiles().removeRecordFileNoFollow(projectDir, rel);
}

/** The person wrote in this chat: the agent's refusal streak starts over. Never throws. */
export function clearRefusalStreak(projectDir: string, session: string): void {
  try {
    const rel = streakFile(session);
    if (rel !== null) dropStreak(projectDir, rel);
  } catch {
    // A streak left on disk only stops later than it would.
  }
}

/**
 * The Stop hook's question: did the guard group just stop this chat's turn on
 * a run of identical refusals? Then the person decides what comes next, and
 * the stop is not carried on. Answers once (the mark is spent), and the next
 * call, refusal or message of the person's clears it too. Never throws.
 */
export function takeRefusalStop(projectDir: string, session: unknown): boolean {
  try {
    const rel = streakFile(session);
    if (rel === null || !existsSync(join(projectDir, rel))) return false;
    const files = recordFiles();
    if (readStreak(files, join(projectDir, rel))?.stopped !== true) return false;
    files.removeRecordFileNoFollow(projectDir, rel);
    return true;
  } catch {
    return false;
  }
}

function readStreak(files: RecordFiles, path: string): Streak | null {
  try {
    const raw = JSON.parse(
      files.readRegularFileNoFollowOrThrow(path, "refusal streak", STREAK_MAX_BYTES).toString("utf-8"),
    ) as Partial<Streak> | null;
    return raw && typeof raw.call === "string" && typeof raw.count === "number" ? (raw as Streak) : null;
  } catch {
    return null;
  }
}

/** The line Claude Code shows the person when it stops the turn. */
export function repeatedRefusalStopReason(tool: string, count: number): string {
  return (
    `AI-DLC stopped the agent: it tried the same ${tool} call ${count} times in a row, ` +
    "and AI-DLC refused it each time for the same reason. Read the refusal above, then tell the agent what to do next."
  );
}

/**
 * Count one PreToolUse answer (`code` 2 is a refusal with `reason`) against
 * the chat's streak. Returns the stop line when this refusal reaches the
 * limit, else null. Anything it cannot read or write counts nothing. Never throws.
 */
export function noteRefusal(projectDir: string, input: string, code: number, reason: string): string | null {
  try {
    const payload = JSON.parse(input) as {
      hook_event_name?: unknown;
      session_id?: unknown;
      agent_id?: unknown;
      tool_name?: unknown;
      tool_input?: unknown;
    };
    if (payload.hook_event_name !== "PreToolUse") return null;
    const rel = streakFile(payload.session_id);
    if (rel === null) return null;
    if (code !== 2) {
      dropStreak(projectDir, rel);
      return null;
    }
    // No engine folder yet (no AI-DLC work here): nothing is written into the project.
    if (!existsSync(join(projectDir, ENGINE_FOLDER))) return null;
    const files = recordFiles();
    const tool = typeof payload.tool_name === "string" ? payload.tool_name : "tool";
    // A Bash or Task `description` is the agent's own label for the call, often
    // reworded on a retry; it changes nothing the checks decide on.
    const toolInput = payload.tool_input && typeof payload.tool_input === "object"
      ? { ...(payload.tool_input as Record<string, unknown>), description: undefined }
      : payload.tool_input ?? null;
    const call = createHash("sha256")
      .update(JSON.stringify([payload.agent_id ?? null, tool, toolInput, reason]))
      .digest("hex");
    const prior = readStreak(files, join(projectDir, rel));
    const count = prior?.call === call ? prior.count + 1 : 1;
    if (count >= REPEATED_REFUSAL_LIMIT) {
      // The count starts over, and the file stays as the stop's mark, so a
      // Stop hook run after it lets the turn end (takeRefusalStop). A helper's
      // stop ends only the helper, and the main agent's Stop is not about it.
      if (payload.agent_id == null) {
        files.writeRecordFileNoFollow(projectDir, rel, `${JSON.stringify({ call, count: 0, stopped: true })}\n`);
      } else {
        files.removeRecordFileNoFollow(projectDir, rel);
      }
      return repeatedRefusalStopReason(tool, count);
    }
    files.writeRecordFileNoFollow(projectDir, rel, `${JSON.stringify({ call, count })}\n`);
  } catch {
    // A streak this process cannot keep stops nothing.
  }
  return null;
}
