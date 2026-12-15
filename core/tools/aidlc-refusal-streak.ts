// The same refused call, again and again: when a check before a tool call
// refuses the identical call with the identical reason REPEATED_REFUSAL_LIMIT
// times in a row in one chat, the agent is retrying instead of reading the
// refusal, and every retry spends tokens (#1344). The dispatcher then stops the
// turn and says so to the person (runHookModule in aidlc.ts, for Claude Code's
// guard group only).
//
// The streak is one small file per chat under the sessions folder. A call the
// checks let through, a different refusal, and the stop itself start it over,
// so a refusal the agent reads and acts on never adds up. The most measured on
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

export const REPEATED_REFUSAL_LIMIT = 5;

/** The streak folder, under the project's sessions folder (sessionsDir: aidlc/.aidlc-engine/sessions). */
const ENGINE_FOLDER = join("aidlc", ".aidlc-engine");
export const REFUSAL_STREAK_DIR = join(ENGINE_FOLDER, "sessions", "refusal-streak");

const STREAK_MAX_BYTES = 1024;
// The shape validSessionId accepts, so a host's session id never leaves the folder.
const SESSION_ID = /^[A-Za-z0-9._-]{1,180}$/;

interface Streak {
  call: string;
  count: number;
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
    const session = payload.session_id;
    if (payload.hook_event_name !== "PreToolUse" || typeof session !== "string") return null;
    if (!SESSION_ID.test(session) || session === "." || session === "..") return null;
    const rel = join(REFUSAL_STREAK_DIR, `${session}.json`);
    if (code !== 2) {
      if (existsSync(join(projectDir, rel))) recordFiles().removeRecordFileNoFollow(projectDir, rel);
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
      files.removeRecordFileNoFollow(projectDir, rel);
      return repeatedRefusalStopReason(tool, count);
    }
    files.writeRecordFileNoFollow(projectDir, rel, `${JSON.stringify({ call, count })}\n`);
  } catch {
    // A streak this process cannot keep stops nothing.
  }
  return null;
}
