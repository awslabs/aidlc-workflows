// aidlc-decision-file.ts — a report's decision carried in a file
// (`report --decision-file <file>`), for values no shell on the way can keep
// whole: on Windows, cmd.exe replaces a %NAME% or !NAME! pair even inside
// quotes and ends a command at a line break, and the aidlc launcher is read by
// cmd.exe again (#4807). The file sits in the request-text folder and is read
// as every request file is (readRequestFileResult in aidlc-log.ts): a plain
// file directly inside it, through no link, up to REQUEST_MAX_BYTES, removed
// once the decision is recorded. The agent writes it with its file tool on the
// normal gate path (stage-protocol.md Part 0, step 4); the state tool writes
// it for the step it prints when a refused direct call carried such a value.
import { isReadOnlyEngineProbe, writeRecordFileNoFollow } from "./aidlc-lib.ts";
import { REQUEST_TEXT_DIR } from "./aidlc-runtime-paths.ts";

/** The report flags a decision file may carry, each with a value: the person's
 *  decision, never the report's own shape (`--stage`, `--result`, `--unit`). */
export const DECISION_FILE_VALUE_FLAGS: readonly string[] = [
  "--user-input", "--reason", "--message", "--accept-finding", "--reject-finding", "--reopen-finding", "--fix-finding",
];
export const DECISION_FILE_FLAGS: readonly string[] = [...DECISION_FILE_VALUE_FLAGS, "--override-blocking-sensors"];
export const DECISION_FILE_EXAMPLE = `${REQUEST_TEXT_DIR}/decision.json`;
export const DECISION_FILE_USAGE =
  `--decision-file needs a file directly inside ${REQUEST_TEXT_DIR}/ in this project holding {"args": [...]}, ` +
  `the report's decision flags and their values as they would go on the line (${DECISION_FILE_FLAGS.join(", ")}), ` +
  `for example ${DECISION_FILE_EXAMPLE} holding {"args": ["--reject-finding", "<review-artifact>#R-NN=<their reason>"]}.`;
// Decisions are short; a list past this is not one.
const DECISION_FILE_MAX_ARGS = 64;

/** The arguments a decision file carries, or the refusal. */
export function parseDecisionFile(text: string): string[] | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `The decision file is not JSON. ${DECISION_FILE_USAGE}`;
  }
  const args = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { args?: unknown }).args : undefined;
  if (!Array.isArray(args) || args.length === 0) return `The decision file has no "args" list. ${DECISION_FILE_USAGE}`;
  if (args.length > DECISION_FILE_MAX_ARGS) {
    return `The decision file lists ${args.length} arguments; a decision has at most ${DECISION_FILE_MAX_ARGS}.`;
  }
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag: unknown = args[i];
    if (typeof flag !== "string" || !DECISION_FILE_FLAGS.includes(flag)) {
      const shown = typeof flag === "string" ? JSON.stringify(flag) : `not text (${typeof flag})`;
      return `The decision file's item ${i + 1} is ${shown}, where one of the decision flags goes: ${DECISION_FILE_FLAGS.join(", ")}.`;
    }
    out.push(flag);
    if (!DECISION_FILE_VALUE_FLAGS.includes(flag)) continue;
    const value: unknown = args[++i];
    if (typeof value !== "string") return `The decision file's ${flag} has no value after it.`;
    // A line break or a tab is text the file is for; the rest of the control
    // characters AI-DLC's records cannot keep.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      return `The decision file's ${flag} value holds a control character.`;
    }
    out.push(value);
  }
  return out;
}

/** The decision file a printed step names for the values a refused call
 *  carried (aidlc-state.ts ownedTransitionStep), written by the engine itself,
 *  or null when it cannot be written. A read-only probe names it unwritten, as
 *  a request file is (aidlc-orchestrate.ts requestFileFor). */
export function decisionFileFor(projectDir: string, name: string, args: readonly string[]): string | null {
  const word = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  const file = `${REQUEST_TEXT_DIR}/${word || "decision"}.json`;
  try {
    if (!isReadOnlyEngineProbe()) writeRecordFileNoFollow(projectDir, file, `${JSON.stringify({ args }, null, 2)}\n`);
    return file;
  } catch {
    return null;
  }
}
