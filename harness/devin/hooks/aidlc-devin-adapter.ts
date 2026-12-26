#!/usr/bin/env bun
// aidlc-devin-adapter.ts — the Devin CLI hook shim (AUTHORED shell file; the
// aidlc-*.ts hook bodies beside it are PACKAGED core, byte-shared with the
// Claude Code harness). ONE shim normalizes the Devin payload to the
// ClaudeCodeHookInput shape and subprocess-pipes into the named core hook,
// forwarding stdout/exit code.
//
// Devin payloads are near-isomorphic to Claude Code's (same stdin JSON
// contract, same hookSpecificOutput/decision/exit-code output contract) with
// one load-bearing difference: the tool names differ. Devin calls its shell
// tool `exec` (not `Bash`), its edit tool `edit` (not `Edit`), its subagent
// tool `run_subagent` (not `Task`), its plan tool `todo_write` (not
// `TaskUpdate`), its question tool `ask_user_question` (not
// `AskUserQuestion`), and so on. The core hooks hardcode the Claude tool
// names (Bash/Edit/Write/Read/Task/TaskUpdate/...), so this shim translates
// Devin tool names to Claude tool names before piping.
//
// Tool-name map (Devin → Claude, confirmed in the Devin CLI hooks docs at
// lifecycle-hooks.mdx lines 355-365):
//   exec             → Bash
//   edit             → Edit
//   write            → Write
//   read             → Read
//   run_subagent     → Task
//   todo_write       → TaskUpdate
//   notebook_edit    → NotebookEdit
//   notebook_read    → NotebookRead
//   glob             → Glob
//   grep             → Grep
//   apply_patch      → (parse the *** Add|Update File: envelope, fan out
//                       one Write/Edit per file — same as codex)
//   webfetch         → WebFetch
//   ask_user_question→ AskUserQuestion
//   skill            → Skill
//   request_scope    → RequestScope
//
// DIFFERENCES FROM THE CODEX ADAPTER (do NOT copy these codex-specific parts):
//   1. No duplicate-delivery replay cache. Devin does not deliver every
//      event twice (codex does). The adapter runs the core hook and returns
//      directly — no DEDUPE_ROOT, slotDir, responseFile, pruneStale,
//      replayResponse, persistResponse, or bypassReplay.
//   2. No D-4 session-end reconcile. Devin HAS a SessionEnd event (codex does
//      not). The session-end target just pipes to aidlc-session-end.ts
//      verbatim. No reconcilePriorSession, no heartbeat file.
//   3. No general bind-bash-session target. Only opt-in usage commands need
//      the exact Devin exec hook payload, even when sessions share a daemon.
//   4. Tool names differ (see map above). The adapter MUST translate Devin
//      tool names to the Claude tool names the core hooks hardcode.
//
// Output contracts:
//   - session-start: the core hook prints {"additionalContext": "..."};
//     Devin expects the hookSpecificOutput wrapper (same as codex/Claude) —
//     the shim re-wraps.
//   - record-human-turn: the core's context line ({"additionalContext":
//     "..."} for PostToolUse or UserPromptSubmit) is re-wrapped the same
//     way and forwarded; a cancelled picker prints nothing.
//   - continue-workflow: {"decision":"block","reason"} passes through VERBATIM
//     — the contract is identical on Devin (stop_hook_active included).
//   - PreToolUse guards (reviewer-scope, review-freeze, plan-approval-guard,
//     state-transition-guard, deliver-stage-rules): exit 2 + stderr to block;
//     exit 0 to allow.
//   - everything else: advisory; stdout ignored, exit 0.
//
// Usage (wired in .devin/hooks.v1.json):
//   bun .devin/hooks/aidlc-devin-adapter.ts <target>
// where <target> ∈ session-start | session-end | record-human-turn |
//                  state-transition-guard | reviewer-scope | review-freeze |
//                  plan-approval-guard | deliver-stage-rules | bind-usage-session |
//                  audit-and-sensors | sync-workflow-state | log-subagent |
//                  rebuild-stage-graph | validate-state | continue-workflow

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseDispatchRecord,
  REVIEW_AGENT_RE,
} from "./aidlc-reviewer-scope.ts";
import {
  annotateSubagentInflight,
  discardSubagentInflight,
  errorMessage,
  findSubagentInflight,
  isNonAnswer,
  matchSubagentInflight,
  recordHookDrop,
  recordHookTrace,
  resolveProjectFlag,
  REVIEWER_DISPATCH_TTL_MS,
  reviewerDispatchPath,
  validSessionId,
  writeHookStatusFile,
} from "../tools/aidlc-lib.ts";
import { bunLaunchFlags, copyLaunchPrefix } from "../tools/aidlc-runtime-paths.ts";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));

// --- Devin → Claude tool-name map -------------------------------------------
//
// The core hooks hardcode Claude tool names (Bash/Edit/Write/...). Devin uses
// different externally-visible names (exec/edit/write/...). This map translates
// before piping. apply_patch is special-cased (envelope parsing + fan-out), so
// it is absent from the map.
const DEVIN_TO_CLAUDE_TOOL: Record<string, string> = {
  exec: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  run_subagent: "Task",
  todo_write: "TaskUpdate",
  notebook_edit: "NotebookEdit",
  notebook_read: "NotebookRead",
  glob: "Glob",
  grep: "Grep",
  webfetch: "WebFetch",
  ask_user_question: "AskUserQuestion",
  skill: "Skill",
  request_scope: "RequestScope",
};

interface DevinHookInput {
  hook_event_name?: string;
  session_id?: string;
  prompt_id?: string;
  cwd?: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  tool_use_id?: string;
  agent_type?: string;
  agent_id?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  user_prompt?: string;
  message?: string;
  reason?: string;
  summary?: string;
}

// --- ask_user_question response parsing (for record-human-turn) --------------
//
// Mirrors the codex adapter: detect whether the user made an explicit
// selection in an ask_user_question response, and collect the reply of every
// question it asked. Devin's PostToolUse tool_response is an object
// {success, output, error} where `output` is a JSON string; the normalizer
// extracts it before parsing. A non-string tool_response that lacks an
// `output` string field yields no selection → skip (advisory).
//
// Four inner answer shapes are recognized. The outer {answers: {...}}
// wrapper may be present (Claude Code, synthetic Devin fixtures) or absent
// (real Devin interactive exports):
//   1. Claude Code: {answers: {<question id>: {answers: ["<string>"]}}}
//      — keyed by question id; value is a non-array object with an `answers`
//      array of plain strings.
//   2. Devin synthetic: {answers: {<question text>: [{selected: ["<label>"], custom_text: ""}]}}
//      — keyed by question TEXT (not id); value is an ARRAY of objects each
//      with a `selected` (string[]) and `custom_text` (string) field. For
//      "Other" free-text: {selected: ["Other"], custom_text: "<text>"}. For
//      multi-select: {selected: ["<opt1>", "<opt2>"], custom_text: ""}.
//   3. Devin 3000.6.14 native: {<question text>: {selected: ["<label>"], skipped: false}}
//      — keyed by question TEXT; value is a SINGLE object (not an array) with
//      a `selected` (string[]) and `skipped` (boolean) field. Captured from a
//      real interactive session export; the original export has been removed
//      from the working tree and is recoverable from Git history.
//   4. Devin 3000.11.3 over ACP (captured live, fixture
//      postToolUse_askUserQuestion_acp3000_11_3_batchOther): the output string
//      is "User answered your questions:\n" + a pretty-printed JSON object
//      keyed by question TEXT, each value
//      {selected: string[], custom_text?: string, skipped: boolean} — the
//      shape of (3) plus custom_text. multi_select rides on
//      tool_input.questions[]. A batch answers every question in one map; a
//      question answered through "Other" carries {selected: ["Other"],
//      custom_text: "<their words>"}, and a declined or cancelled question
//      fires NO PostToolUse at all (the tool call fails), so it changes
//      nothing here.

// Normalize Devin's PostToolUse tool_response into the JSON string the
// selection parsers expect. Devin delivers {success, output, error}; the
// answer payload is JSON-encoded inside `output`. If the caller already
// passed a string (test fixtures, codex), pass it through. Devin 3000.6.14
// prefixes the JSON with "User answered your questions:\n" — extract the
// JSON object starting at the first `{` so JSON.parse succeeds.
function normalizeToolResponse(toolResponse: unknown): string | null {
  if (typeof toolResponse === "string") return extractJsonFromString(toolResponse);
  if (
    toolResponse !== null &&
    typeof toolResponse === "object" &&
    !Array.isArray(toolResponse)
  ) {
    const obj = toolResponse as Record<string, unknown>;
    if (typeof obj.output === "string") return extractJsonFromString(obj.output);
  }
  return null;
}

// If the string is pure JSON, return it as-is. If it has a non-JSON prefix
// (e.g. "User answered your questions:\n{...}"), extract the JSON starting
// at the first `{` and return that substring.
function extractJsonFromString(s: string): string {
  const trimmed = s.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;
  const braceIdx = s.indexOf("{");
  if (braceIdx > 0) return s.slice(braceIdx);
  return s;
}

// Distinguish a cancelled/dismissed ask_user_question from an answered one
// whose response shape the parser does not recognize. The adapter must only
// SKIP the HUMAN_TURN mint for genuine cancellations; an unrecognized answer
// shape still means the user interacted, and the gate fails closed without a
// HUMAN_TURN (the S08 bug on Devin 3000.6.14).
//
// Cancellation signals, in priority order:
//   1. tool_response.success === false — Devin marks a dismissed widget
//   2. the `output` string is a cancellation phrase (isNonAnswer)
// A `success: true` response is a positive answer signal — mint regardless of
// whether the inner answer shape is recognized. No `success` field falls
// through to the text check.
function isAskUserQuestionCancellation(devin: DevinHookInput): boolean {
  const tr = devin.tool_response;
  if (tr === null || tr === undefined) return false;
  if (typeof tr === "object" && !Array.isArray(tr)) {
    const obj = tr as Record<string, unknown>;
    if (obj.success === false) return true;
    if (obj.success === true) return false;
  }
  const json = normalizeToolResponse(tr);
  if (json === null) return false;
  return isNonAnswer(json);
}

function offeredOptionLabels(toolInput: unknown): Map<string, Set<string>> {
  const offered = new Map<string, Set<string>>();
  if (toolInput === null || typeof toolInput !== "object") return offered;
  const questions = (toolInput as Record<string, unknown>).questions;
  if (!Array.isArray(questions)) return offered;
  for (const question of questions) {
    if (question === null || typeof question !== "object") continue;
    const record = question as Record<string, unknown>;
    if (typeof record.id !== "string" || !Array.isArray(record.options)) continue;
    const labels = new Set<string>();
    for (const option of record.options) {
      if (typeof option === "string") labels.add(option.trim());
      else if (option !== null && typeof option === "object") {
        const candidate = option as Record<string, unknown>;
        for (const key of ["label", "value", "text"] as const) {
          if (typeof candidate[key] === "string") labels.add(candidate[key].trim());
        }
      }
    }
    offered.set(record.id, labels);
  }
  return offered;
}

function offeredOptionLabelsByText(toolInput: unknown): Map<string, Set<string>> {
  const offered = new Map<string, Set<string>>();
  if (toolInput === null || typeof toolInput !== "object") return offered;
  const questions = (toolInput as Record<string, unknown>).questions;
  if (!Array.isArray(questions)) return offered;
  for (const question of questions) {
    if (question === null || typeof question !== "object") continue;
    const record = question as Record<string, unknown>;
    if (typeof record.question !== "string" || !Array.isArray(record.options)) continue;
    const labels = new Set<string>();
    for (const option of record.options) {
      if (typeof option === "string") labels.add(option.trim());
      else if (option !== null && typeof option === "object") {
        const candidate = option as Record<string, unknown>;
        for (const key of ["label", "value", "text"] as const) {
          if (typeof candidate[key] === "string") labels.add(candidate[key].trim());
        }
      }
    }
    offered.set(record.question, labels);
  }
  return offered;
}

function hasExplicitHumanSelection(toolResponse: unknown, toolInput?: unknown): boolean {
  const json = normalizeToolResponse(toolResponse);
  if (json === null) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const response = parsed as Record<string, unknown>;
  // The answers object may be wrapped in {answers: {...}} or be the top-level
  // object itself (real Devin 3000.6.14 interactive export has no wrapper).
  let answers: unknown = response;
  if ("answers" in response) answers = (response as Record<string, unknown>).answers;
  if (answers === null || typeof answers !== "object" || Array.isArray(answers)) return false;
  const selections = Object.entries(answers as Record<string, unknown>);
  if (selections.length === 0) return false;
  const offered = offeredOptionLabels(toolInput);
  const offeredByText = offeredOptionLabelsByText(toolInput);
  return selections.every(([questionKey, selection]) => {
    // Claude Code shape: non-array object with an `answers` array of strings.
    if (selection !== null && typeof selection === "object" && !Array.isArray(selection)) {
      const record = selection as Record<string, unknown>;
      if (Array.isArray(record.answers)) {
        return record.answers.length > 0 && record.answers.every((answer) => {
          if (typeof answer !== "string" || answer.trim().length === 0) return false;
          return !isNonAnswer(answer) || offered.get(questionKey)?.has(answer.trim()) === true;
        });
      }
      // Devin 3000.6.14 native shape: single object with `selected` array and
      // `skipped` boolean (not an array of objects like the synthetic shape).
      if (Array.isArray(record.selected)) {
        if (record.skipped === true) return false;
        const custom =
          typeof record.custom_text === "string" ? record.custom_text.trim() : "";
        const offeredOther = offeredByText.get(questionKey)?.has("Other") === true;
        const texts: string[] = [];
        for (const label of record.selected) {
          if (typeof label !== "string") continue;
          const trimmed = label.trim();
          if (trimmed === "Other" && !offeredOther) continue;
          texts.push(label);
        }
        if (custom.length > 0) texts.push(custom);
        if (texts.length === 0) return false;
        return texts.every((text) => {
          if (text.trim().length === 0) return false;
          return !isNonAnswer(text) || offeredByText.get(questionKey)?.has(text.trim()) === true;
        });
      }
      return false;
    }
    // Devin shape: array of {selected: string[], custom_text: string} objects.
    if (Array.isArray(selection)) {
      if (selection.length === 0) return false;
      return selection.every((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
        const record = entry as Record<string, unknown>;
        if (!Array.isArray(record.selected) || record.skipped === true) return false;
        const custom =
          typeof record.custom_text === "string" ? record.custom_text.trim() : "";
        const offeredOther = offeredByText.get(questionKey)?.has("Other") === true;
        const texts: string[] = [];
        for (const label of record.selected) {
          if (typeof label !== "string") continue;
          const trimmed = label.trim();
          if (trimmed === "Other" && !offeredOther) continue;
          texts.push(label);
        }
        if (custom.length > 0) texts.push(custom);
        if (texts.length === 0) return false;
        return texts.every((text) => {
          if (text.trim().length === 0) return false;
          return !isNonAnswer(text) || offeredByText.get(questionKey)?.has(text.trim()) === true;
        });
      });
    }
    return false;
  });
}

// Every answered question in an ask_user_question tool_response, in the order
// tool_input.questions lists them; answer keys that match no listed question
// follow, in their own order. `key` is the answer map's key; `question` is the
// listed question's text when the key equals that question's text or its `id`,
// else the key itself. A question whose reply comes out empty — a skipped one,
// or a shape none of the rules read — gets no entry.
function pickerAnswers(
  toolResponse: unknown,
  toolInput: unknown,
): Array<{ key: string; question: string; reply: string[] }> {
  const json = normalizeToolResponse(toolResponse);
  if (json === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const response = parsed as Record<string, unknown>;
  // The answers object may be wrapped in {answers: {...}} or be the top-level
  // object itself (real Devin interactive exports have no wrapper).
  const answers = "answers" in response ? response.answers : response;
  if (answers === null || typeof answers !== "object" || Array.isArray(answers)) return [];
  const picks = answers as Record<string, unknown>;

  const offeredByText = offeredOptionLabelsByText(toolInput);

  // Devin's native answer object: {selected: string[], custom_text?: string,
  // skipped?: boolean}. A free-text "Other" pick's words ride in custom_text —
  // "Other" itself is the row's name, never the person's words; a blank
  // "Other" with no custom_text (when "Other" was not explicitly offered) is
  // no answer.
  const nativeReply = (value: unknown, questionKey: string): string[] => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.selected) || record.skipped === true) return [];
    const labels = record.selected
      .filter((label): label is string => typeof label === "string")
      .map((label) => label.trim())
      .filter((label) => label !== "");
    const custom =
      typeof record.custom_text === "string" ? record.custom_text.trim() : "";
    if (custom !== "") {
      return [...labels.filter((label) => label !== "Other"), custom];
    }
    if (offeredByText.get(questionKey)?.has("Other") === true) return labels;
    return labels.filter((label) => label !== "Other");
  };
  const replyOf = (value: unknown, questionKey: string): string[] => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed !== "" ? [trimmed] : [];
    }
    if (Array.isArray(value)) {
      // Devin synthetic shape: an array of {selected, custom_text} objects.
      return value.flatMap((entry) => nativeReply(entry, questionKey));
    }
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.answers)) {
        // Claude Code shape: {answers: ["<string>"]}.
        return record.answers
          .filter((answer): answer is string => typeof answer === "string" && answer.trim() !== "")
          .map((answer) => answer.trim());
      }
      return nativeReply(record, questionKey);
    }
    return [];
  };

  const asked =
    toolInput !== null && typeof toolInput === "object" &&
    Array.isArray((toolInput as Record<string, unknown>).questions)
      ? (toolInput as { questions: unknown[] }).questions
      : [];
  const entries: Array<{ key: string; question: string; reply: string[] }> = [];
  const used = new Set<string>();
  for (const item of asked) {
    if (item === null || typeof item !== "object") continue;
    const listed = item as Record<string, unknown>;
    const key = Object.keys(picks).find(
      (candidate) =>
        !used.has(candidate) &&
        (candidate === listed.question ||
          (typeof listed.id === "string" && candidate === listed.id)),
    );
    if (key === undefined) continue;
    const questionText = typeof listed.question === "string" ? listed.question : key;
    const reply = replyOf(picks[key], questionText);
    if (reply.length === 0) continue;
    used.add(key);
    entries.push({
      key,
      question: questionText,
      reply,
    });
  }
  for (const [key, value] of Object.entries(picks)) {
    if (used.has(key)) continue;
    const reply = replyOf(value, key);
    if (reply.length === 0) continue;
    entries.push({ key, question: key, reply });
  }
  return entries;
}

// Distinguish a known unanswered ask_user_question (empty output, timeout with
// afkTimeoutMs, empty answers map, all-skipped, or blank "Other") from an
// unrecognized future answer shape (the S08 fallback). Only called when
// pickerAnswers() extracted zero answers.
function isKnownAnswerShape(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (Array.isArray(value)) {
    return value.every(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        Array.isArray((entry as Record<string, unknown>).selected),
    );
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Array.isArray(record.answers) || Array.isArray(record.selected);
  }
  return false;
}

function isUnansweredAskUserQuestion(toolResponse: unknown): boolean {
  if (
    toolResponse !== null &&
    typeof toolResponse === "object" &&
    !Array.isArray(toolResponse) &&
    "afkTimeoutMs" in (toolResponse as Record<string, unknown>)
  ) {
    return true;
  }
  const json = normalizeToolResponse(toolResponse);
  if (json === null || json.trim() === "") return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const response = parsed as Record<string, unknown>;
  if ("afkTimeoutMs" in response) return true;
  const answers = "answers" in response ? response.answers : response;
  if (answers === null) return true;
  if (typeof answers !== "object" || Array.isArray(answers)) return false;
  const entries = Object.values(answers as Record<string, unknown>);
  if (entries.length === 0) return true;
  return entries.every(isKnownAnswerShape);
}

// --- Core-hook subprocess plumbing ------------------------------------------

// Every core hook file this adapter can spawn, in one list. Doctor's "Devin
// hook dispatch" probe iterates the same list the call sites use, and the
// CoreHookFile param type makes a new call site that forgets to list its file
// fail typecheck.
export const CORE_HOOK_FILES = [
  "aidlc-session-start.ts",
  "aidlc-session-end.ts",
  "aidlc-record-human-turn.ts",
  "aidlc-state-transition-guard.ts",
  "aidlc-reviewer-scope.ts",
  "aidlc-review-freeze.ts",
  "aidlc-plan-approval-guard.ts",
  "aidlc-deliver-stage-rules.ts",
  "aidlc-fold-usage.ts",
  "aidlc-write-audit-log.ts",
  "aidlc-run-sensors.ts",
  "aidlc-sync-workflow-state.ts",
  "aidlc-log-subagent.ts",
  "aidlc-rebuild-stage-graph.ts",
  "aidlc-validate-state.ts",
  "aidlc-continue-workflow.ts",
] as const;
export type CoreHookFile = (typeof CORE_HOOK_FILES)[number];

// One argv builder for both spawn variants so the two call shapes cannot
// drift. The compiled dispatcher only accepts the `engine hook <name>` verb —
// a bare `hook <name>` exits 2 "unknown command 'hook'", which blocks every
// guard with a misleading reason and silently no-ops every advisory hook.
// Exported for doctor's dispatch probe: callers pass a stand-in executable so
// no hook is spawned to learn which argv each hook file would emit.
export function coreCommand(
  hookFile: CoreHookFile,
  executable = process.env.AIDLC_COMPILED_EXECUTABLE,
): { command: string[]; authorityToken: string } {
  // Reuse the exact bun binary running this adapter; the child must not depend on
  // PATH containing bun (the hook environment often lacks the bun install dir).
  const hook = hookFile.replace(/^aidlc-|\.ts$/g, "");
  // record-human-turn is the authority-minting hook: it refuses to run as a
  // bare script and only activates through the dispatcher's internal route
  // under a per-spawn token, so project code cannot forge a host prompt.
  const authorityToken = hook === "record-human-turn" ? randomUUID() : "";
  const command = executable
    ? authorityToken
      ? [executable, "--internal-aidlc-record-human-turn", join(HOOKS_DIR, hookFile)]
      : [executable, "engine", "hook", hook]
    : authorityToken
      ? [
          process.execPath,
          ...bunLaunchFlags(),
          join(HOOKS_DIR, "..", "tools", "aidlc.ts"),
          "--internal-aidlc-record-human-turn",
          join(HOOKS_DIR, hookFile),
        ]
      : [process.execPath, ...bunLaunchFlags(), join(HOOKS_DIR, hookFile)];
  return { command, authorityToken };
}

function runCore(hookFile: CoreHookFile, input: string): { stdout: string; code: number } {
  const { command, authorityToken } = coreCommand(hookFile);
  const r = Bun.spawnSync(command, {
    stdin: Buffer.from(input, "utf-8"),
    stdout: "pipe",
    stderr: "ignore",
    cwd: projectDir,
    env: authorityToken
      ? { ...projectEnv, AIDLC_INTERNAL_HUMAN_TURN_TOKEN: authorityToken }
      : projectEnv,
  });
  return { stdout: r.stdout?.toString() ?? "", code: r.exitCode ?? 0 };
}

// Variant capturing stderr — the reviewer-scope / review-freeze /
// plan-approval-guard / state-transition-guard / deliver-stage-rules block
// channel (exit 2 + the reason on stderr) must survive the pipe, unlike the
// advisory hooks above.
function runCoreWithStderr(
  hookFile: CoreHookFile,
  input: string,
): { stdout: string; stderr: string; code: number } {
  const { command, authorityToken } = coreCommand(hookFile);
  const hook = hookFile.replace(/^aidlc-|\.ts$/g, "");
  const noteFailure = (reason: string): void => {
    // Keep the diagnostic bounded and do not copy raw tool input or child
    // stderr (which may contain sensitive command arguments) into the log.
    const message = `${hook} ${reason} under the Devin adapter`;
    recordHookDrop(projectDir, hook, message);
    writeHookStatusFile(join(projectDir, ".devin", "hooks-health"), `${hook}.drops`,
      `${new Date().toISOString()}\t${message}\n`, "append");
  };
  try {
    const r = Bun.spawnSync(command, {
      stdin: Buffer.from(input, "utf-8"),
      stdout: "pipe",
      stderr: "pipe",
      cwd: projectDir,
      env: authorityToken
        ? { ...projectEnv, AIDLC_INTERNAL_HUMAN_TURN_TOKEN: authorityToken }
        : projectEnv,
    });
    const code = r.exitCode ?? 1;
    if (code !== 0 && code !== 2) {
      noteFailure(r.signalCode ? `was stopped by ${r.signalCode}` : `exited ${code}`);
    }
    return {
      stdout: r.stdout?.toString() ?? "",
      stderr: r.stderr?.toString() ?? "",
      code,
    };
  } catch {
    noteFailure("could not start");
    return { stdout: "", stderr: "", code: 1 };
  }

}

// Re-wrap the core context output ({"additionalContext": ...}) into the
// hookSpecificOutput envelope Devin consumes (same contract as Claude Code
// and Codex for SessionStart / UserPromptSubmit).
function wrapContext(coreStdout: string, eventName: string): string {
  try {
    const parsed = JSON.parse(coreStdout) as { additionalContext?: string };
    if (parsed.additionalContext) {
      return `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: eventName,
          additionalContext: parsed.additionalContext,
        },
      })}\n`;
    }
  } catch {
    // unparseable core output — pass through untouched
  }
  return coreStdout;
}

// Rewrite tool_name in the raw stdin JSON from the Devin name to the Claude
// name the core hook hardcodes. Used by targets that pipe "verbatim with
// rewrite" (the rest of the payload passes through unchanged). If the tool
// name is not in the map, the stdin is returned verbatim.
function rewriteStdinToolName(rawInput: string, devin: DevinHookInput): string {
  const mapped = devin.tool_name ? DEVIN_TO_CLAUDE_TOOL[devin.tool_name] : undefined;
  if (!mapped) return rawInput;
  try {
    const parsed = JSON.parse(rawInput) as Record<string, unknown>;
    parsed.tool_name = mapped;
    if (devin.tool_name === "exec") {
      delete parsed.aidlc_shell;
      if (devin.tool_input?.shell_flavor === "powershell") {
        parsed.aidlc_shell = "powershell";
      }
    }
    return JSON.stringify(parsed);
  } catch {
    return rawInput;
  }
}

// Lift tool_input.workdir into the top-level cwd field the core
// plan-approval-guard reads (parsed.cwd in its installedEngineArgs).
// The guard's installedEngineArgs resolves the tool script path against cwd
// (isTrustedToolFile / resolve(cwd, script)). Without this lift, a framework
// tool command run from a subdirectory (Devin passes the subdirectory as
// workdir) fails installed-engine recognition because the guard resolves the
// script path against the project root.
function rewriteStdinCwd(rawInput: string, devin: DevinHookInput): string {
  const workdir = devin.tool_input?.workdir;
  if (typeof workdir !== "string" || !workdir) return rawInput;
  try {
    const parsed = JSON.parse(rawInput) as Record<string, unknown>;
    if (typeof parsed.cwd !== "string" || !parsed.cwd) {
      parsed.cwd = workdir;
      return JSON.stringify(parsed);
    }
    return rawInput;
  } catch {
    return rawInput;
  }
}

// Devin run_subagent native input: { profile, task, title, is_background? }.
// The core dispatch hooks read subagent_type / prompt / run_in_background, so
// both PreToolUse arms that handle run_subagent normalize through this one
// helper: `profile` is the only identity and `task` the only brief. The
// native keys ride along in `core` (spread first) so the core's field order —
// prompt before task — keeps the payload recognizable; the stage-rule arm's
// reverse translation strips the injected aliases before anything goes back
// to Devin.
function normalizeRunSubagentInput(ti: Record<string, unknown>): {
  core: Record<string, unknown>;
  profile: string;
} {
  const profile = typeof ti.profile === "string" ? ti.profile : "";
  const task = typeof ti.task === "string" ? ti.task : "";
  const core: Record<string, unknown> = { ...ti };
  if (profile) core.subagent_type = profile;
  if (task) core.prompt = task;
  if (ti.is_background === true) core.run_in_background = true;
  return { core, profile };
}

// --- apply_patch envelope parsing --------------------------------------------
//
// Same parser as the codex adapter: extracts *** Add|Update File: directives
// from the patch envelope text (tool_input.command) and returns one
// {path, tool} per file (Add → Write, Update → Edit). Delete File and Move to
// are handled by the caller (reviewer-scope / review-freeze) where they are
// sibling writes for scope purposes.

function patchedFiles(command: string): Array<{ path: string; tool: "Write" | "Edit" }> {
  const out: Array<{ path: string; tool: "Write" | "Edit" }> = [];
  for (const m of command.matchAll(/^\*\*\* (Add|Update) File: (.+)$/gm)) {
    const rel = m[2].trim();
    out.push({
      path: isAbsolute(rel) ? rel : join(projectDir, rel),
      tool: m[1] === "Add" ? "Write" : "Edit",
    });
  }
  return out;
}

// --- Subagent lifecycle classification (log-subagent) -------------------------
//
// Devin emits no SubagentStart/SubagentStop hook events (C16 on 3000.10.31:
// the key is not loadable in either config location; SubagentStop exists in
// the binary only as an output-envelope name — which is exactly the payload
// shape we synthesize for the core hook). This arm reconstructs the Claude
// pair from the tool outputs Devin DOES produce. The output strings are an
// undocumented, versioned host contract pinned from the 3000.10.31 binary
// and tests/fixtures/devin-hook-payloads/native-contracts-3000.10.31.json; every
// match is anchored at the start of the first output line and tolerant of
// the leading tab the binary emits.

// Extract the host's output text from a Devin PostToolUse tool_response
// ({success, output, error}); a bare-string response (synthetic fixtures) is
// itself the output.
function subagentToolOutput(toolResponse: unknown): string {
  if (typeof toolResponse === "string") return toolResponse;
  if (
    toolResponse !== null &&
    typeof toolResponse === "object" &&
    !Array.isArray(toolResponse)
  ) {
    const output = (toolResponse as Record<string, unknown>).output;
    if (typeof output === "string") return output;
  }
  return "";
}

function toolResponseFailed(toolResponse: unknown): boolean {
  return (
    toolResponse !== null &&
    typeof toolResponse === "object" &&
    !Array.isArray(toolResponse) &&
    (toolResponse as Record<string, unknown>).success === false
  );
}

// Strip the single leading tab the binary emits before the status line.
function unindentSubagentOutput(output: string): string {
  return output.startsWith("\t") ? output.slice(1) : output;
}

// "Background subagent started with agent_id=<id>. …" — the launch
// acknowledgment, the ONLY non-terminal run_subagent success output.
// Returns the embedded agent id, or null.
function matchSubagentLaunchAck(output: string): string | null {
  const m = /^Background subagent started with agent_id=([^\s.]+)/.exec(
    unindentSubagentOutput(output),
  );
  return m ? m[1] : null;
}

// Foreground / resumed run_subagent terminal envelopes:
//   "Subagent agent_id=<id> completed successfully:\n\n<report>"
//   "Subagent <id> exited with an error:…"
//   "Subagent error: …"      (dispatch-level error carrying no agent id)
// Returns {agentId} — agentId undefined for the id-less error form — or null
// when the output is not a terminal envelope.
function matchSubagentTerminal(output: string): { agentId?: string } | null {
  const out = unindentSubagentOutput(output);
  const m = /^(?:Subagent|Sidekick) (?:agent_id=)?(\S+) (?:completed successfully:|exited with an error)/.exec(
    out,
  );
  if (m) return { agentId: m[1] };
  if (/^Subagent error:/.test(out)) return {};
  return null;
}

// read_subagent terminal envelopes:
//   "Subagent <id> completed. Its full report is delivered in the
//    <subagent_completion_notification> message; you do not need to read it
//    again."                                        (first terminal read)
//   "Subagent <id> completed successfully:\n\n<report>"  (re-served report)
//   "Subagent <id> exited with an error. The error details are delivered in
//    the <subagent_completion_notification> message."   (error terminal —
//    binary-pinned; a denied-tool child reads as 'completed', C12)
// Returns the embedded agent id plus the message to forward: the re-served
// report when present, else the one-line status.
function matchSubagentReadTerminal(
  output: string,
): { agentId: string; message: string } | null {
  const m = /^(?:Subagent|Sidekick) (?:agent_id=)?(\S+) (?:completed|exited with an error)/.exec(
    unindentSubagentOutput(output),
  );
  if (!m) return null;
  return { agentId: m[1], message: subagentTerminalMessage(output) };
}

// "Subagent is still running." / "No subagent found with agent_id=…" — the
// non-terminal read outputs.
function isSubagentReadPending(output: string): boolean {
  const out = unindentSubagentOutput(output);
  return (
    /^Subagent is still running\./.test(out) ||
    /^No subagent found\b/.test(out)
  );
}

// "output minus the header line": the completed-successfully envelope
// carries the agent's report after its status line; every other terminal
// form is a one-line status forwarded whole (the core trims to 200 chars).
function subagentTerminalMessage(output: string): string {
  const out = unindentSubagentOutput(output);
  const nl = out.indexOf("\n");
  return nl < 0 ? out : out.slice(nl + 1).replace(/^\s+/, "");
}

// A status header is not a report. The exact successful terminal variant
// is distinguishable from the first-read notification, whose report is
// delivered separately by the host.
function isEmptySubagentReport(output: string): boolean {
  return /^(?:Subagent|Sidekick) (?:agent_id=)?\S+ completed successfully:[ \t]*(?:\r?\n[\s]*)?$/.test(
    unindentSubagentOutput(output),
  );
}

// Forward a synthesized Claude-shaped SubagentStop payload to the core
// log-subagent hook. The core completes the in-flight entry by exact agent
// id when one is carried (falling back to the legacy session splice only
// when the session has no annotated entries) and appends SUBAGENT_COMPLETED.
function forwardSubagentStop(
  agentType: string | undefined,
  agentId: string | undefined,
  message: string,
  emptyReport = false,
): void {
  runCore(
    "aidlc-log-subagent.ts",
    JSON.stringify({
      hook_event_name: emptyReport ? "SubagentEmptyReport" : "SubagentStop",
      ...(devin.session_id ? { session_id: devin.session_id } : {}),
      ...(agentType ? { agent_type: agentType } : {}),
      ...(agentId ? { agent_id: agentId } : {}),
      ...(message ? { last_assistant_message: message } : {}),
    }),
  );
}

// --- Reviewer attribution window (reviewer-scope) ------------------------------
//
// Devin child hook payloads carry no structured identity — C17 on
// 3000.10.31 captured every child event (read/grep/glob/exec/edit Pre+Post)
// as the same six-key envelope with no profile, agent_type, or agent_id, and
// C19 showed a background child's events interleave inside a foreground
// reviewer's dispatch under the same session_id with nothing structural to
// tell them apart. The only host-carried reviewer identity is the `profile`
// field on the parent's run_subagent dispatch PreToolUse, so the adapter
// keeps a per-session attribution window:
//
//   <record>/.aidlc-engine/reviewer-window/<session_id>.json
//
// opened by a valid FOREGROUND reviewer dispatch (the dispatch record must
// be fresh and name that profile — task text is never trusted) and closed at
// the dispatch's own PostToolUse (the log-subagent arm — the child's events
// sit strictly between the parent's Pre and Post) plus every boundary the
// host guarantees: UserPromptSubmit, SessionStart/SessionEnd, and the
// PreToolUse of run_subagent/read_subagent/ask_user_question (tools a
// foreground child cannot hold). A hook-denied dispatch emits no PostToolUse
// (C21), so denial paths close the window adapter-side. Stop is NOT a close
// point: a foreground child's own Stop enters the shared stream before the
// parent's PostToolUse (C14/C17) and another hook may still answer it with
// decision:block, after which the child resumes its review — closing there
// would strip attribution mid-review. The core continue-workflow no longer
// does this itself: the dispatch window below lets the child Stop through
// without consulting the workflow (3000.11.3 C0/S3). Ctrl+B and cancel both
// return the parent's run_subagent call, so the PostToolUse close already
// covers them.
//
// While a window is open, every path/search/shell PreToolUse on that session
// is forwarded to the core reviewer-scope hook with agent_type set to the
// window's profile; the core's identity check (`agent_type ===
// dispatch.reviewer`) and matcher decide — the matcher is never duplicated
// here. One window per session; identity can never be forged from task text.

interface ReviewerWindow {
  version: 1;
  sessionId: string;
  toolUseId: string;
  profile: string;
  promptId?: string;
  openedAtMs: number;
}

// The window lives beside the dispatch record under the intent's
// .aidlc-engine/ state dir (the same transient, already-gitignored family).
function reviewerWindowPath(sessionId: string): string {
  return join(
    dirname(reviewerDispatchPath(projectDir)),
    "reviewer-window",
    `${sessionId}.json`,
  );
}

// Write the window atomically (temp + rename). A second valid dispatch
// overwrites — one window per session. Best-effort: a write failure drops a
// line and leaves the session unattributed (fail-open). No-op without a
// valid session id.
function openReviewerWindow(
  w: Omit<ReviewerWindow, "version" | "openedAtMs">,
): void {
  const session = validSessionId(w.sessionId);
  if (!session) return;
  try {
    const path = reviewerWindowPath(session);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ ...w, sessionId: session, version: 1, openedAtMs: Date.now() })}\n`,
      "utf-8",
    );
    renameSync(tmp, path);
  } catch (error) {
    recordHookDrop(
      projectDir,
      "reviewer-scope",
      `could not open the Devin reviewer attribution window: ${errorMessage(error)}`,
    );
  }
}

// Load the session's window with the same staleness discipline as the
// dispatch record: absent → null; older than the freshness window → janitor
// + drop line; malformed JSON/shape → drop line. Never throws.
function readReviewerWindow(
  sessionId: string | undefined,
): ReviewerWindow | null {
  const session = validSessionId(sessionId);
  if (!session) return null;
  const path = reviewerWindowPath(session);
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return null; // ENOENT is the common case — no window open.
  }
  let w: ReviewerWindow;
  try {
    const parsed: unknown = JSON.parse(raw);
    const o = parsed as Partial<ReviewerWindow> | null;
    if (
      o === null ||
      typeof o !== "object" ||
      o.version !== 1 ||
      o.sessionId !== session ||
      typeof o.profile !== "string" ||
      o.profile.length === 0 ||
      typeof o.openedAtMs !== "number"
    ) {
      throw new Error("shape");
    }
    w = o as ReviewerWindow;
  } catch {
    recordHookDrop(
      projectDir,
      "reviewer-scope",
      "Devin reviewer window is malformed; attribution skipped",
    );
    return null;
  }
  if (Date.now() - w.openedAtMs > REVIEWER_DISPATCH_TTL_MS) {
    try {
      unlinkSync(path);
    } catch {
      // Janitor failure is non-fatal — the staleness check already refused it.
    }
    recordHookDrop(
      projectDir,
      "reviewer-scope",
      "ignoring an orphaned Devin reviewer window (older than the freshness window); cleaned it up",
    );
    return null;
  }
  return w;
}

// Drop the session's window. Idempotent (ENOENT ignored); a no-op for an
// invalid session id. Called at every boundary the host guarantees — see the
// section header for the full list.
function closeReviewerWindow(sessionId: string | undefined): void {
  const session = validSessionId(sessionId);
  if (!session) return;
  try {
    unlinkSync(reviewerWindowPath(session));
  } catch {
    // ENOENT — no window was open.
  }
}

// The attribution state is read-only for the reviewer it describes — a child
// that could rewrite or delete its own window would shed the binding. The
// state lives outside construction/, so the core scope matcher itself would
// allow it; while attributed, any forwarded tool_input field (a path or the
// exec command text) that names reviewer-window is refused before the core
// is consulted.
function namesReviewerWindow(toolInput: Record<string, unknown>): boolean {
  const scan = (v: unknown): boolean => {
    if (typeof v === "string") {
      return /reviewer-window/i.test(v.replace(/\\/g, "/"));
    }
    if (Array.isArray(v)) return v.some(scan);
    if (v !== null && typeof v === "object") {
      return Object.values(v as Record<string, unknown>).some(scan);
    }
    return false;
  };
  return scan(toolInput);
}

// --- Foreground dispatch window (continue-workflow child-Stop carve-out) ------
//
// The 3000.11.3 hook-capture probe showed a FOREGROUND child's own Stop
// enters the parent's hook stream between the run_subagent PreToolUse and
// its PostToolUse — same session_id, same prompt_id, stop_hook_active=false,
// identical env (C0, S3): nothing on the payload distinguishes it from the
// parent's Stop. Piping it to the core continue-workflow is harmful: with a
// pending dispatch-subagent directive the core answers decision:block and
// the host feeds the reason to the CHILD, steering it mid-dispatch (S3's
// block turned the child's report into the injected text) and spending the
// parent's block budget. The adapter therefore keeps a second per-session
// file beside the reviewer window —
//
//   <record>/.aidlc-engine/dispatch-window/<session_id>.json
//
// — opened by EVERY foreground run_subagent PreToolUse in the reviewer-scope
// arm (any profile; the mechanism is about the host's foreground-child
// semantics, not reviewer attribution) and closed at the dispatch's own
// PostToolUse in log-subagent (matched by tool_use_id) plus the same
// boundaries the reviewer window honours. While it is open, the
// continue-workflow arm allows the session's Stop without consulting the
// core — a Stop inside a live foreground dispatch can only be the child's.
//
// Denials: R3b proved every PreToolUse hook entry still runs after an
// earlier entry denies (no ordering, no short-circuit), so a denied dispatch
// cannot rely on which arm ran first. Every AIDLC arm that refuses a
// run_subagent (reviewer-scope's own two, plan-approval-guard,
// deliver-stage-rules) also writes <session>.denied.json {version,
// toolUseId}; the Stop check honours a window only when no denial names its
// toolUseId, so either arm order is safe. A run_subagent denied by a
// NON-AIDLC hook is the known residual: it leaves the window open until the
// next boundary, so that one parent Stop is allowed instead of nudged (the
// design fails toward letting the stop through).

interface DispatchWindow {
  version: 1;
  sessionId: string;
  toolUseId: string;
  profile: string;
  openedAtMs: number;
}

function dispatchWindowDir(): string {
  return join(dirname(reviewerDispatchPath(projectDir)), "dispatch-window");
}

function dispatchWindowPath(sessionId: string): string {
  return join(dispatchWindowDir(), `${sessionId}.json`);
}

function dispatchDeniedPath(sessionId: string): string {
  return join(dispatchWindowDir(), `${sessionId}.denied.json`);
}

// Open (or replace — a new dispatch is a boundary) the session's foreground
// dispatch window. Atomic temp + rename, best-effort like the reviewer
// window: a write failure drops a line and the next child Stop takes the
// normal core path. No-op without a valid session id.
function openDispatchWindow(
  w: Omit<DispatchWindow, "version" | "openedAtMs">,
): void {
  const session = validSessionId(w.sessionId);
  if (!session) return;
  try {
    const path = dispatchWindowPath(session);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ ...w, sessionId: session, version: 1, openedAtMs: Date.now() })}\n`,
      "utf-8",
    );
    renameSync(tmp, path);
  } catch (error) {
    recordHookDrop(
      projectDir,
      "reviewer-scope",
      `could not open the Devin foreground dispatch window: ${errorMessage(error)}`,
    );
  }
}

// Load the session's window with the reviewer window's staleness discipline:
// absent → null; older than the freshness window → janitor + drop line;
// malformed JSON/shape → drop line. Never throws. `hook` names the arm the
// drop lines attribute to.
function readDispatchWindow(
  sessionId: string | undefined,
  hook: string,
): DispatchWindow | null {
  const session = validSessionId(sessionId);
  if (!session) return null;
  const path = dispatchWindowPath(session);
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return null; // ENOENT is the common case — no window open.
  }
  let w: DispatchWindow;
  try {
    const parsed: unknown = JSON.parse(raw);
    const o = parsed as Partial<DispatchWindow> | null;
    if (
      o === null ||
      typeof o !== "object" ||
      o.version !== 1 ||
      o.sessionId !== session ||
      typeof o.toolUseId !== "string" ||
      o.toolUseId.length === 0 ||
      typeof o.profile !== "string" ||
      o.profile.length === 0 ||
      typeof o.openedAtMs !== "number"
    ) {
      throw new Error("shape");
    }
    w = o as DispatchWindow;
  } catch {
    recordHookDrop(
      projectDir,
      hook,
      "Devin foreground dispatch window is malformed; child-Stop carve-out skipped",
    );
    return null;
  }
  if (Date.now() - w.openedAtMs > REVIEWER_DISPATCH_TTL_MS) {
    try {
      unlinkSync(path);
    } catch {
      // Janitor failure is non-fatal — the staleness check already refused it.
    }
    recordHookDrop(
      projectDir,
      hook,
      "ignoring an orphaned Devin foreground dispatch window (older than the freshness window); cleaned it up",
    );
    return null;
  }
  return w;
}

// Drop the session's window. Idempotent (ENOENT ignored); a no-op for an
// invalid session id. When onlyToolUseId is given (the dispatch's own
// PostToolUse) only the window that dispatch opened is closed — a newer
// dispatch's window, or a leftover file the read cannot identify, survives.
function closeDispatchWindow(
  sessionId: string | undefined,
  onlyToolUseId?: string,
): void {
  const session = validSessionId(sessionId);
  if (!session) return;
  const path = dispatchWindowPath(session);
  if (onlyToolUseId !== undefined) {
    let toolUseId: unknown;
    try {
      toolUseId = (
        JSON.parse(readFileSync(path, "utf-8")) as Partial<DispatchWindow>
      ).toolUseId;
    } catch {
      return; // Nothing readable to match — leave it for the janitor.
    }
    if (toolUseId !== onlyToolUseId) return;
  }
  try {
    unlinkSync(path);
  } catch {
    // ENOENT — no window was open.
  }
}

// Record that a run_subagent with this tool_use_id was refused by an AIDLC
// arm. The Stop check consults the file instead of relying on PreToolUse
// hook ordering (R3b). No-op without a valid session or tool_use_id — a
// window could not have opened without one either.
function markDispatchDenied(
  sessionId: string | undefined,
  toolUseId: string | undefined,
  hook: string,
): void {
  const session = validSessionId(sessionId);
  if (!session || typeof toolUseId !== "string" || toolUseId === "") return;
  try {
    const path = dispatchDeniedPath(session);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, toolUseId })}\n`, "utf-8");
    renameSync(tmp, path);
  } catch (error) {
    recordHookDrop(
      projectDir,
      hook,
      `could not record the Devin run_subagent denial: ${errorMessage(error)}`,
    );
  }
}

// Drop the session's denial record at human/session boundaries (the window's
// own close points clear both). Idempotent; a stale file is harmless anyway
// — it can only ever suppress a window naming its own tool_use_id.
function clearDispatchDenied(sessionId: string | undefined): void {
  const session = validSessionId(sessionId);
  if (!session) return;
  try {
    unlinkSync(dispatchDeniedPath(session));
  } catch {
    // ENOENT — nothing was denied.
  }
}

// The continue-workflow consult: a live foreground dispatch whose own Stop
// is the only Stop that can arrive. Returns the window when one is present,
// fresh, and not denied for its own tool_use_id.
function foregroundDispatchActive(
  sessionId: string | undefined,
): DispatchWindow | null {
  const w = readDispatchWindow(sessionId, "continue-workflow");
  if (!w) return null;
  let deniedToolUseId: unknown;
  try {
    deniedToolUseId = (
      JSON.parse(readFileSync(dispatchDeniedPath(w.sessionId), "utf-8")) as {
        toolUseId?: unknown;
      }
    ).toolUseId;
  } catch {
    return w; // No readable denial — the window stands.
  }
  return deniedToolUseId === w.toolUseId ? null : w;
}

// --- Targets ------------------------------------------------------------------

let projectDir = "";
let projectEnv: Record<string, string | undefined> = {};
let rawInput = "";
let devin: DevinHookInput = {};

export async function run(
  target: string,
  input: string,
  _extraArgs: string[] = [],
): Promise<number> {
  rawInput = "";
  devin = {};
  if (!process.stdin.isTTY) {
    try {
      rawInput = input;
      if (rawInput.length > 0) devin = JSON.parse(rawInput) as DevinHookInput;
    } catch {
      return 0; // malformed stdin — advisory hooks fail open
    }
  }

  const projectDirRaw =
    process.env.DEVIN_PROJECT_DIR ?? devin.cwd ?? process.cwd();
  projectDir = isAbsolute(projectDirRaw)
    ? projectDirRaw
    : resolve(process.cwd(), projectDirRaw);
  const payloadSessionId = validSessionId(devin.session_id);
  if (payloadSessionId) {
    process.env.AIDLC_SESSION_OVERRIDE = payloadSessionId;
    process.env.AIDLC_SESSION_OVERRIDE_SOURCE = "payload";
  }
  projectEnv = {
    ...process.env,
    AIDLC_PROJECT_DIR: projectDir,
    CLAUDE_PROJECT_DIR: projectDir,
    DEVIN_PROJECT_DIR: projectDir,
  };
  // The adapter's own resolveProjectFlag fallback (project flags file)
  // resolves via AIDLC_PROJECT_DIR — set it on this process too, matching
  // what the piped core hooks see through projectEnv.
  process.env.AIDLC_PROJECT_DIR = projectDir;

  const tool = devin.tool_name ?? "";

  switch (target) {
    case "bind-usage-session": {
      if (devin.hook_event_name !== "PreToolUse" || tool !== "exec" || !payloadSessionId ||
        process.env.AIDLC_DEVIN_USAGE !== "1" ||
        resolveProjectFlag("AIDLC_DISABLE_USAGE_TRACKING") === "1") return 0;
      const command = devin.tool_input?.command;
      if (typeof command !== "string") return 0;
      // The shell and the hook may share a daemon across conversations. Bind
      // only complete, read-only AI-DLC commands to this exec's payload ID.
      const copy = `${copyLaunchPrefix(".devin")} .devin/tools/aidlc.ts `;
      const prefix = command.startsWith(copy) ? copy : "aidlc ";
      if (!command.startsWith(prefix)) return 0;
      const args = command.slice(prefix.length).trim();
      const status = /^(?:engine status|--status)(?:[ \t]+--(?:space|intent)(?:[ \t]+|=)(?:\w[\w.-]*|'\w[\w. -]*'|"\w[\w. -]*"))*$/;
      const doctor = /^(?:--)?doctor(?: +--(?:verbose|json|quiet))*$/;
      if (!status.test(args) && !doctor.test(args)) return 0;
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { command: `${prefix}${args} --devin-usage-session ${payloadSessionId}` },
        },
      }));
      return 0;
    }

    case "session-start": {
      // A session boundary ends any reviewer attribution the previous
      // incarnation left behind (a resumed session keeps its session_id but
      // its foreground children are gone) — and any dispatch-window state.
      closeReviewerWindow(devin.session_id);
      closeDispatchWindow(devin.session_id);
      clearDispatchDenied(devin.session_id);
      // Forward {hook_event_name:"SessionStart", source, session_id?} to the
      // core session-start hook; re-wrap the core's {"additionalContext":...}
      // stdout into hookSpecificOutput.{hookEventName:"SessionStart",
      // additionalContext}. This delivers the welcome message (replacing
      // Claude's companyAnnouncements).
      const fwd = JSON.stringify({
        hook_event_name: "SessionStart",
        source: devin.source ?? "startup",
        ...(devin.session_id ? { session_id: devin.session_id } : {}),
      });
      const r = runCore("aidlc-session-start.ts", fwd);
      if (r.code === 0 && devin.hook_event_name === "SessionStart") {
        try {
          mkdirSync(join(projectDir, ".devin"), { recursive: true });
          writeFileSync(
            join(projectDir, ".devin", ".aidlc-session-start.local.json"),
            `${JSON.stringify({
              lastRun: new Date().toISOString(),
              // Link the evidence to the Devin session that produced it: doctor
              // warns when a newer session records turns with no fresher
              // marker (hooks stopped dispatching between sessions).
              ...(typeof devin.session_id === "string" && devin.session_id
                ? { sessionId: devin.session_id }
                : {}),
            })}\n`,
            "utf-8",
          );
        } catch {
          process.stderr.write("AI-DLC: could not write Devin SessionStart evidence; check .devin write permissions and rerun /aidlc --doctor after restarting Devin CLI.\n");
        }
      }
      const wrapped = wrapContext(r.stdout, "SessionStart");
      if (wrapped) process.stdout.write(wrapped);
      return 0;
    }

    case "session-end": {
      // Session teardown is a reviewer-window and dispatch-window boundary.
      closeReviewerWindow(devin.session_id);
      closeDispatchWindow(devin.session_id);
      clearDispatchDenied(devin.session_id);
      // Devin HAS a SessionEnd event (unlike codex). Pipe stdin verbatim to
      // the core session-end hook. Advisory.
      runCore("aidlc-session-end.ts", rawInput);
      return 0;
    }

    case "record-human-turn": {
      // UserPromptSubmit (and an ask_user_question PostToolUse) are human
      // boundaries — a foreground reviewer or child cannot span one.
      closeReviewerWindow(devin.session_id);
      closeDispatchWindow(devin.session_id);
      clearDispatchDenied(devin.session_id);
      // For ask_user_question PostToolUse, skip ONLY for genuine cancellations
      // (success:false or cancellation text). An unrecognized answer shape
      // still means the user interacted — the PostToolUse firing is evidence
      // of that — and the gate fails closed without a HUMAN_TURN (the S08 bug
      // on Devin 3000.6.14: the parser couldn't recognize the real interactive
      // tool_response shape, so it skipped the mint and every later gate
      // refused). For UserPromptSubmit and all other events, always forward.
      // The core's context output (the message-id note, the unanswered-picker
      // notice) is re-wrapped and forwarded; a genuine cancellation stays
      // silent.
      if (
        tool === "ask_user_question" &&
        !hasExplicitHumanSelection(devin.tool_response, devin.tool_input) &&
        isAskUserQuestionCancellation(devin)
      ) {
        return 0;
      }
      if (tool === "ask_user_question") {
        // A question box's reply is forwarded as the picker reply it is (the
        // same PostToolUse picker contract the Codex adapter and Claude Code
        // use), never as typed prompt text: the core hook keeps each
        // question's reply word for word (picker entries, gate words), and a
        // free-text "Other" answer stays the person's own words instead of
        // collapsing to the row label. tool_input carries only the questions,
        // with multiSelect normalized so the core's several-picks rule sees
        // multi_select. Known unanswered shapes (empty output, timeout with
        // afkTimeoutMs, empty answers map, all-skipped, or blank "Other")
        // forward {answers:{}} so core records QUESTION_UNANSWERED instead of
        // minting HUMAN_TURN. An unrecognized future shape with success:true
        // still forwards {answer:""} (the S08 fallback).
        const entries = pickerAnswers(devin.tool_response, devin.tool_input);
        const unanswered = entries.length === 0 && isUnansweredAskUserQuestion(devin.tool_response);
        const asked = Array.isArray(devin.tool_input?.questions)
          ? devin.tool_input.questions
          : [];
        const answerText =
          asked.length <= 1
            ? (entries[0]?.reply.join(", ") ?? "")
            : entries.map((e) => `${e.question}: ${e.reply.join(", ")}`).join("\n");
        const turn = runCore(
          "aidlc-record-human-turn.ts",
          JSON.stringify({
            hook_event_name: "PostToolUse",
            ...(devin.session_id ? { session_id: devin.session_id } : {}),
            tool_name: "ask_user_question",
            tool_input: {
              questions: asked.map((q) => {
                const record =
                  q !== null && typeof q === "object" ? (q as Record<string, unknown>) : {};
                return {
                  ...record,
                  multiSelect: record.multi_select === true || record.multiSelect === true,
                };
              }),
            },
            tool_response:
              entries.length > 0
                ? {
                    answer: answerText,
                    answers: Object.fromEntries(entries.map((e) => [e.key, e.reply])),
                  }
                : unanswered
                  ? { answers: {} }
                  : { answer: "" },
          }),
        );
        if (turn.stdout) process.stdout.write(wrapContext(turn.stdout, "PostToolUse"));
        return 0;
      }
      const responseText =
        devin.prompt ||
        devin.user_prompt ||
        devin.message ||
        "";
      const turn = runCore(
        "aidlc-record-human-turn.ts",
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          ...(devin.session_id ? { session_id: devin.session_id } : {}),
          ...(devin.prompt_id ? { prompt_id: devin.prompt_id } : {}),
          prompt: responseText,
        }),
      );
      if (turn.stdout) process.stdout.write(wrapContext(turn.stdout, "UserPromptSubmit"));
      return 0;
    }

    case "state-transition-guard": {
      // Only exec can name aidlc-state.ts. For exec, rewrite tool_name to
      // Bash and pipe to the core state-transition-guard (stderr variant;
      // exit 2 + stderr preserved, exit on 2). Everything else permits.
      if (tool === "exec") {
        const rewritten = rewriteStdinToolName(rawInput, devin);
        const r = runCoreWithStderr("aidlc-state-transition-guard.ts", rewritten);
        if (r.code === 2) {
          process.stderr.write(r.stderr);
          process.exit(2);
        }
      }
      process.exit(0);
      break;
    }

    case "reviewer-scope": {
      // PreToolUse: the per-unit reviewer read-scope bound, plus the
      // Devin-only attribution window (see the ReviewerWindow section
      // above). Devin child events carry no identity (C17), so this arm
      // does two jobs:
      //   run_subagent   — the dispatch IS the identity event. Validate it
      //     (foreground only, no pending background subagents for the
      //     session) and open the window when a fresh dispatch record names
      //     this reviewer.
      //   every other tool — normalize to the Claude shape and pipe to the
      //     core hook, attaching agent_type from the open window when one
      //     exists. The core's identity check and matcher decide; unknown
      //     and no-path tools fail open without a subprocess.
      const scopeDisabled =
        resolveProjectFlag("AIDLC_DISABLE_REVIEWER_SCOPE_HOOK") === "1";
      if (tool === "run_subagent") {
        // A new dispatch is a boundary: foreground subagents serialize on
        // the host, so a second run_subagent can only arrive after the
        // first returned. Close first — a refusal below (or a later guard's
        // denial, which emits no PostToolUse — C21) leaves no residual
        // attribution.
        closeReviewerWindow(devin.session_id);
        const { profile } = normalizeRunSubagentInput(devin.tool_input ?? {});
        // Open the foreground dispatch window for EVERY run_subagent — any
        // profile. A foreground child's own Stop is indistinguishable from
        // the parent's on the payload (3000.11.3 C0), so continue-workflow
        // consults this file to let the child Stop through. A background
        // dispatch opens nothing: its child Stop arrives after the launch
        // ack, already covered by the core pending-background carve-out.
        if (
          devin.tool_input?.is_background !== true &&
          typeof devin.tool_use_id === "string" &&
          devin.tool_use_id !== ""
        ) {
          openDispatchWindow({
            sessionId: devin.session_id ?? "",
            toolUseId: devin.tool_use_id,
            profile,
          });
        }
        if (!REVIEW_AGENT_RE.test(profile)) return 0;
        if (!scopeDisabled) {
          // A background reviewer is unenforceable: its child events
          // interleave indistinguishably with other children under the same
          // session (C19). The remedy is named so the conductor can
          // re-dispatch correctly.
          if (devin.tool_input?.is_background === true) {
            process.stderr.write(
              "A per-unit reviewer must run in the foreground on Devin (omit is_background) so its reads can be attributed to it; re-dispatch the reviewer without is_background.\n",
            );
            recordHookDrop(
              projectDir,
              "reviewer-scope",
              "refused a background reviewer dispatch (unattributable)",
            );
            // No dispatch window was opened for a background dispatch; the
            // mark is harmless and keeps the denial contract uniform.
            markDispatchDenied(
              devin.session_id,
              devin.tool_use_id,
              "reviewer-scope",
            );
            return 2;
          }
          try {
            if (matchSubagentInflight(projectDir, devin.session_id).active) {
              process.stderr.write(
                "Read every pending background subagent with read_subagent before dispatching a reviewer; their tool calls share this session and could not be told apart from the reviewer's.\n",
              );
              recordHookDrop(
                projectDir,
                "reviewer-scope",
                "refused a reviewer dispatch while background subagents are pending",
              );
              markDispatchDenied(
                devin.session_id,
                devin.tool_use_id,
                "reviewer-scope",
              );
              return 2;
            }
          } catch {
            // A broken in-flight ledger must not block the dispatch.
          }
        }
        // Open the window only when a FRESH dispatch record names THIS
        // reviewer. A missing/stale/mismatched/unreadable record opens
        // nothing — the core's own missing-record advisory covers
        // attributed calls, and the dispatch itself is not blocked here.
        try {
          const recordPath = reviewerDispatchPath(projectDir);
          if (
            existsSync(recordPath) &&
            Date.now() - statSync(recordPath).mtimeMs <=
              REVIEWER_DISPATCH_TTL_MS &&
            parseDispatchRecord(readFileSync(recordPath, "utf-8"))
              ?.reviewer === profile
          ) {
            openReviewerWindow({
              sessionId: devin.session_id ?? "",
              toolUseId: devin.tool_use_id ?? "",
              profile,
              ...(devin.prompt_id ? { promptId: devin.prompt_id } : {}),
            });
          }
        } catch {
          // An unreadable record must not block the dispatch.
        }
        return 0;
      }
      // Tools a foreground child cannot hold mark its dispatch over — the
      // parent is reading results or asking the human.
      if (tool === "read_subagent" || tool === "ask_user_question") {
        closeReviewerWindow(devin.session_id);
        closeDispatchWindow(devin.session_id);
        return 0;
      }

      const window = readReviewerWindow(devin.session_id);
      const agentType = window?.profile;
      const ti = devin.tool_input ?? {};
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.length > 0 ? v : undefined;

      // Normalize the Devin tool call into Claude-shaped core calls.
      // Devin's grep `pattern` is the CONTENT regex the core deliberately
      // never scans (matching file content is not a file access), so it is
      // dropped — only the path-shaped fields forward: glob_pattern → glob,
      // path → the search root. A grep carrying neither still forwards an
      // empty tool_input so the core judges the implied "." root.
      // apply_patch fans out one Write/Edit per parsed file (Delete File /
      // Move to are sibling writes for scope purposes).
      const calls: Array<{
        tool_name: string;
        tool_input: Record<string, unknown>;
      }> = [];
      switch (tool) {
        case "read": {
          const p = str(ti.file_path);
          if (p) calls.push({ tool_name: "Read", tool_input: { file_path: p } });
          break;
        }
        case "notebook_read": {
          const p = str(ti.notebook_path);
          if (p) {
            calls.push({
              tool_name: "NotebookRead",
              tool_input: { notebook_path: p },
            });
          }
          break;
        }
        case "glob": {
          const pattern = str(ti.pattern);
          const path = str(ti.path);
          if (pattern || path) {
            calls.push({
              tool_name: "Glob",
              tool_input: {
                ...(pattern ? { pattern } : {}),
                ...(path ? { path } : {}),
              },
            });
          }
          break;
        }
        case "grep": {
          const glob = str(ti.glob_pattern);
          const path = str(ti.path);
          calls.push({
            tool_name: "Grep",
            tool_input: {
              ...(glob ? { glob } : {}),
              ...(path ? { path } : {}),
            },
          });
          break;
        }
        case "edit":
        case "write": {
          const p = str(ti.file_path);
          if (p) {
            calls.push({
              tool_name: DEVIN_TO_CLAUDE_TOOL[tool],
              tool_input: { file_path: p },
            });
          }
          break;
        }
        case "notebook_edit": {
          const p = str(ti.notebook_path);
          if (p) {
            calls.push({
              tool_name: "NotebookEdit",
              tool_input: { notebook_path: p },
            });
          }
          break;
        }
        case "apply_patch": {
          const command = str(ti.command) ?? "";
          for (const f of patchedFiles(command)) {
            calls.push({ tool_name: f.tool, tool_input: { file_path: f.path } });
          }
          for (const m of command.matchAll(
            /^\*\*\* (?:Delete File|Move to): (.+)$/gm,
          )) {
            const rel = m[1].trim();
            calls.push({
              tool_name: "Edit",
              tool_input: {
                file_path: isAbsolute(rel) ? rel : join(projectDir, rel),
              },
            });
          }
          break;
        }
        case "exec": {
          const command = str(ti.command);
          if (command) {
            calls.push({ tool_name: "Bash", tool_input: { command } });
          }
          break;
        }
        default:
          return 0; // unknown / no-path tools pass unattributed
      }
      if (calls.length === 0) return 0;

      // exec's tool_input.workdir arrives absolute (C17) — lift it to the
      // top-level cwd the core resolves relative command paths against;
      // resolve a relative workdir against the project. Every other tool
      // is judged from the project root.
      const workdir = str(ti.workdir);
      const cwd = workdir
        ? isAbsolute(workdir)
          ? workdir
          : resolve(projectDir, workdir)
        : projectDir;

      for (const call of calls) {
        // The attribution state is read-only for the reviewer it describes.
        if (agentType && !scopeDisabled && namesReviewerWindow(call.tool_input)) {
          process.stderr.write(
            "AI-DLC reviewer attribution state is read-only for the reviewer.\n",
          );
          recordHookDrop(
            projectDir,
            "reviewer-scope",
            "refused a reviewer call naming the reviewer attribution state",
          );
          return 2;
        }
        const r = runCoreWithStderr(
          "aidlc-reviewer-scope.ts",
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: call.tool_name,
            tool_input: call.tool_input,
            ...(call.tool_name === "Bash" && ti.shell_flavor === "powershell"
              ? { aidlc_shell: "powershell" }
              : {}),
            cwd,
            ...(devin.session_id ? { session_id: devin.session_id } : {}),
            ...(agentType ? { agent_type: agentType } : {}),
          }),
        );
        if (r.code === 2) {
          process.stderr.write(r.stderr);
          return 2;
        }
      }
      return 0;
    }

    case "review-freeze": {
      // Same shape as reviewer-scope but piping to aidlc-review-freeze.ts.
      if (tool === "exec") {
        const rewritten = rewriteStdinToolName(rawInput, devin);
        const r = runCoreWithStderr("aidlc-review-freeze.ts", rewritten);
        if (r.code === 2) {
          process.stderr.write(r.stderr);
          return 2;
        }
        return 0;
      }
      if (tool === "edit" || tool === "write" || tool === "notebook_edit") {
        const filePath = (tool === "notebook_edit"
          ? devin.tool_input?.notebook_path
          : devin.tool_input?.file_path) as string | undefined;
        if (typeof filePath === "string" && filePath) {
          const fwd = JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: DEVIN_TO_CLAUDE_TOOL[tool],
            tool_input:
              tool === "notebook_edit"
                ? { notebook_path: filePath }
                : { file_path: filePath },
          });
          const r = runCoreWithStderr("aidlc-review-freeze.ts", fwd);
          if (r.code === 2) {
            process.stderr.write(r.stderr);
            return 2;
          }
        }
        return 0;
      }
      if (tool === "apply_patch") {
        const command = (devin.tool_input?.command as string) ?? "";
        const targets: Array<{ path: string; tool: string }> = patchedFiles(command);
        for (const m of command.matchAll(/^\*\*\* (?:Delete File|Move to): (.+)$/gm)) {
          const rel = m[1].trim();
          targets.push({ path: isAbsolute(rel) ? rel : join(projectDir, rel), tool: "Edit" });
        }
        for (const f of targets) {
          const fwd = JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: f.tool,
            tool_input: { file_path: f.path },
          });
          const r = runCoreWithStderr("aidlc-review-freeze.ts", fwd);
          if (r.code === 2) {
            process.stderr.write(r.stderr);
            return 2;
          }
        }
        return 0;
      }
      return 0;
    }

    case "plan-approval-guard": {
      // PreToolUse: code-generation's plan-before-generation ordering.
      // exec→Bash: pipe to the core guard (stderr variant). tool_input.workdir
      //   is lifted into the top-level cwd first so the guard resolves
      //   framework-tool script paths against the subdirectory (the cwd the
      //   conductor actually ran the command from), not the project root.
      // edit/write/apply_patch→ fan out one Write per touched path.
      // run_subagent→ normalize to the core Task shape
      //   {PreToolUse, Task, {subagent_type, prompt}}; only the developer's
      //   dispatch goes to the core guard.
      // Block contract: exit 2 + stderr.
      if (tool === "exec") {
        const rewritten = rewriteStdinCwd(rewriteStdinToolName(rawInput, devin), devin);
        const r = runCoreWithStderr("aidlc-plan-approval-guard.ts", rewritten);
        if (r.code === 2) {
          process.stderr.write(r.stderr);
          return 2;
        }
        return 0;
      }
      if (tool === "edit" || tool === "write") {
        const filePath = devin.tool_input?.file_path as string | undefined;
        if (typeof filePath === "string" && filePath) {
          const fwd = JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Write",
            tool_input: { file_path: filePath },
            ...(payloadSessionId ? { session_id: payloadSessionId } : {}),
          });
          const r = runCoreWithStderr("aidlc-plan-approval-guard.ts", fwd);
          if (r.code === 2) {
            process.stderr.write(r.stderr);
            return 2;
          }
        }
        return 0;
      }
      if (tool === "apply_patch") {
        const command = (devin.tool_input?.command as string) ?? "";
        const targets: Array<{ path: string; tool: string }> = patchedFiles(command);
        for (const m of command.matchAll(/^\*\*\* (?:Delete File|Move to): (.+)$/gm)) {
          const rel = m[1].trim();
          targets.push({ path: isAbsolute(rel) ? rel : join(projectDir, rel), tool: "Edit" });
        }
        for (const f of targets) {
          const r = runCoreWithStderr(
            "aidlc-plan-approval-guard.ts",
            JSON.stringify({
              hook_event_name: "PreToolUse",
              tool_name: "Write",
              tool_input: { file_path: f.path },
              ...(payloadSessionId ? { session_id: payloadSessionId } : {}),
            }),
          );
          if (r.code === 2) {
            process.stderr.write(r.stderr);
            return 2;
          }
        }
        return 0;
      }
      if (tool !== "run_subagent") {
        return 0;
      }
      // Normalize the native dispatch input and forward the core Task shape
      // {PreToolUse, Task, {subagent_type, prompt}}; only the developer's
      // dispatch goes to the core guard.
      const normalized = normalizeRunSubagentInput(devin.tool_input ?? {});
      if (normalized.profile !== "aidlc-developer-agent") {
        return 0;
      }
      const fwd = JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        ...(devin.session_id ? { session_id: devin.session_id } : {}),
        tool_input: {
          subagent_type: normalized.profile,
          prompt:
            typeof normalized.core.prompt === "string"
              ? normalized.core.prompt
              : "",
        },
      });
      const r = runCoreWithStderr("aidlc-plan-approval-guard.ts", fwd);
      if (r.code === 2) {
        // A denied dispatch emits no PostToolUse (C21) — the window the
        // reviewer-scope arm opened for it must not outlive the refusal,
        // and the denial must be on record whichever arm ran first (R3b).
        closeReviewerWindow(devin.session_id);
        markDispatchDenied(
          devin.session_id,
          devin.tool_use_id,
          "plan-approval-guard",
        );
        process.stderr.write(r.stderr);
        return 2;
      }
      return 0;
    }

    case "deliver-stage-rules": {
      // run_subagent → normalize to the core Task shape and pipe to
      // aidlc-deliver-stage-rules.ts. The core's updatedInput comes back in
      // the core shape, so translate it to Devin's native one by emitting
      // only `task` (Devin merges updatedInput into the tool arguments as a
      // subset, so the changed field alone is the smallest correct rewrite —
      // never the injected subagent_type/prompt/run_in_background aliases and
      // never the pass-through profile/title/is_background keys). The core
      // rewrites the brief under whichever string field it found first, so
      // `task` wins when it carries a new value and `prompt` (the injected
      // alias the core prefers) is the fallback. Exit 2 + stderr on a core
      // block; exit 3 (the preload-fallback path) cannot occur on Devin and
      // any other unexpected code fails open.
      if (tool !== "run_subagent") {
        return 0;
      }
      const normalized = normalizeRunSubagentInput(devin.tool_input ?? {});
      const task = typeof normalized.core.prompt === "string"
        ? normalized.core.prompt
        : "";
      const rewritten = JSON.stringify({
        ...devin,
        tool_name: "Task",
        tool_input: normalized.core,
      });
      const r = runCoreWithStderr("aidlc-deliver-stage-rules.ts", rewritten);
      if (r.code === 2) {
        // A denied dispatch emits no PostToolUse (C21) — the window the
        // reviewer-scope arm opened for it must not outlive the refusal,
        // and the denial must be on record whichever arm ran first (R3b).
        closeReviewerWindow(devin.session_id);
        markDispatchDenied(
          devin.session_id,
          devin.tool_use_id,
          "deliver-stage-rules",
        );
        process.stderr.write(r.stderr);
        return 2;
      }
      if (r.code !== 0) {
        if (r.stderr) process.stderr.write(r.stderr);
        return 0;
      }
      if (r.stdout.trim()) {
        try {
          const updated = (
            JSON.parse(r.stdout) as {
              hookSpecificOutput?: {
                updatedInput?: Record<string, unknown>;
              };
            }
          ).hookSpecificOutput?.updatedInput;
          const out =
            typeof updated?.task === "string" && updated.task !== task
              ? updated.task
              : typeof updated?.prompt === "string" && updated.prompt !== task
                ? updated.prompt
                : undefined;
          if (out !== undefined) {
            process.stdout.write(
              `${JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  updatedInput: { task: out },
                },
              })}\n`,
            );
          }
        } catch {
          // Unparseable core output — nothing to translate; allow.
        }
      }
      return 0;
    }

    case "fold-usage": {
      // Pipe stdin (with tool_name rewrite) to aidlc-fold-usage.ts. Advisory.
      const rewritten = rewriteStdinToolName(rawInput, devin);
      runCore("aidlc-fold-usage.ts", rewritten);
      return 0;
    }

    case "audit-and-sensors": {
      // edit/write→ forward {PostToolUse, Edit|Write, {file_path}} to
      //   aidlc-write-audit-log.ts THEN aidlc-run-sensors.ts.
      // apply_patch→ fan out per parsed file (Add→Write, Update→Edit).
      // Advisory.
      if (tool === "edit" || tool === "write") {
        const filePath = devin.tool_input?.file_path as string | undefined;
        if (typeof filePath === "string" && filePath) {
          const fwd = JSON.stringify({
            hook_event_name: "PostToolUse",
            tool_name: DEVIN_TO_CLAUDE_TOOL[tool],
            tool_input: { file_path: filePath },
          });
          runCore("aidlc-write-audit-log.ts", fwd);
          runCore("aidlc-run-sensors.ts", fwd);
        }
        return 0;
      }
      if (tool === "apply_patch") {
        const command = (devin.tool_input?.command as string) ?? "";
        for (const f of patchedFiles(command)) {
          const fwd = JSON.stringify({
            hook_event_name: "PostToolUse",
            tool_name: f.tool,
            tool_input: { file_path: f.path },
          });
          runCore("aidlc-write-audit-log.ts", fwd);
          runCore("aidlc-run-sensors.ts", fwd);
        }
        return 0;
      }
      return 0;
    }

    case "sync-workflow-state": {
      // todo_write→ map to the TaskUpdate shape. Devin todo_write tool_input
      // has todos:[{content, status, ...}]. Find the first in_progress todo,
      // forward {PostToolUse, TaskUpdate, {status:"in_progress",
      // activeForm: <content>}}. Advisory.
      if (tool === "todo_write") {
        const todos =
          (devin.tool_input?.todos as Array<{
            content?: string;
            status?: string;
            title?: string;
          }>) ?? [];
        const active = todos.find((t) => t.status === "in_progress");
        if (active) {
          const activeForm = active.content ?? active.title ?? "";
          if (activeForm) {
            runCore(
              "aidlc-sync-workflow-state.ts",
              JSON.stringify({
                hook_event_name: "PostToolUse",
                tool_name: "TaskUpdate",
                tool_input: { status: "in_progress", activeForm },
              }),
            );
          }
        }
      }
      return 0;
    }

    case "log-subagent": {
      // PostToolUse for run_subagent / read_subagent (the matcher is
      // ^(run_subagent|read_subagent)$). The synthesized SubagentStart/
      // SubagentStop pair, per the classifier helpers above:
      //   run_subagent + success:false     → failed start (the host refused
      //     (host refused the launch)        the launch — 3000.11.3 R1/R1b):
      //                                      SubagentStartFailed; a background
      //                                      dispatch's un-annotated in-flight
      //                                      entry is discarded + a
      //                                      log-subagent trace line
      //   run_subagent + resume:<id>      → terminal under that agent id
      //   run_subagent + launch ack        → annotate the in-flight entry the
      //                                      deliver-stage-rules PreToolUse
      //                                      created; no core call, no audit
      //   run_subagent + terminal output   → forward a synthesized SubagentStop
      //   run_subagent (background) +      → no-op + a log-subagent drop line
      //     unclassifiable output            (a background PostToolUse is not
      //                                      terminal; the launch ack is its
      //                                      only non-terminal output)
      //   run_subagent (foreground) +      → fail-open terminal forward (the
      //     anything else                    pre-correlation contract: a
      //                                      completion is never dropped)
      //   read_subagent + terminal output  → forward only while an annotated
      //                                      entry for that id is pending
      //                                      (repeated reads and foreign ids
      //                                      are no-ops)
      //   read_subagent + non-terminal     → no-op; unclassifiable → no-op +
      //                                      a log-subagent drop line
      const output = subagentToolOutput(devin.tool_response);
      const input = devin.tool_input ?? {};
      const profile =
        typeof input.profile === "string" && input.profile !== ""
          ? input.profile
          : undefined;
      if (tool === "run_subagent") {
        // The dispatch's PostToolUse is the reviewer window's primary close
        // point — a foreground child's events sit strictly between the
        // parent's Pre and Post (C17), so Post means the reviewer returned.
        // The dispatch window closes here too, matched by tool_use_id.
        closeReviewerWindow(devin.session_id);
        closeDispatchWindow(devin.session_id, devin.tool_use_id);
        // A host-refused start (unknown profile, spawn failure) arrives as
        // success:false with no child and no completion (3000.11.3 R1/R1b) —
        // no SubagentStop is synthesized. A background dispatch's
        // un-annotated in-flight entry is discarded so it cannot keep
        // relaxing Stop enforcement until TTL; a foreground dispatch marked
        // no ledger entry, so there is nothing to discard.
        if (toolResponseFailed(devin.tool_response)) {
          if (input.is_background === true) {
            try {
              discardSubagentInflight(projectDir, devin.session_id);
            } catch (error) {
              recordHookDrop(
                projectDir,
                "log-subagent",
                `could not discard the background-subagent in-flight entry: ${errorMessage(error)}`,
              );
            }
          }
          recordHookTrace(
            projectDir,
            "log-subagent",
            "run_subagent failed to start; no completion recorded",
          );
          runCore("aidlc-log-subagent.ts", JSON.stringify({
            hook_event_name: "SubagentStartFailed",
            ...(devin.session_id ? { session_id: devin.session_id } : {}),
            ...(profile ? { agent_type: profile } : {}),
            reason: "The host refused the launch.",
          }));
          return 0;
        }
        // A resume always runs foreground under the resumed agent id; an
        // annotated entry for that id (an unread earlier background run) is
        // completed by the core's exact-id path.
        const resume =
          typeof input.resume === "string" && input.resume !== ""
            ? input.resume
            : null;
        if (resume) {
          forwardSubagentStop(profile, resume, subagentTerminalMessage(output), isEmptySubagentReport(output));
          return 0;
        }
        const launchedId =
          input.is_background === true ? matchSubagentLaunchAck(output) : null;
        if (launchedId !== null) {
          try {
            annotateSubagentInflight(projectDir, devin.session_id, {
              agentId: launchedId,
              ...(profile ? { agentType: profile } : {}),
            });
          } catch (error) {
            recordHookDrop(
              projectDir,
              "log-subagent",
              `could not annotate the background-subagent in-flight ledger: ${errorMessage(error)}`,
            );
          }
          return 0;
        }
        const terminal = matchSubagentTerminal(output);
        if (terminal !== null) {
          const emptyReport = isEmptySubagentReport(output);
          if (emptyReport && input.is_background === true) {
            try {
              discardSubagentInflight(projectDir, devin.session_id);
            } catch (error) {
              recordHookDrop(projectDir, "log-subagent", `could not discard the empty background report's in-flight entry: ${errorMessage(error)}`);
            }
          }
          forwardSubagentStop(
            profile,
            terminal.agentId,
            subagentTerminalMessage(output),
            emptyReport,
          );
          return 0;
        }
        if (input.is_background === true) {
          // A background dispatch's PostToolUse is not terminal: the launch
          // ack above is its only non-terminal output, so anything else is
          // envelope drift — never mint a completion with no agent id.
          recordHookDrop(
            projectDir,
            "log-subagent",
            "unclassified background run_subagent output",
          );
          return 0;
        }
        forwardSubagentStop(profile, undefined, output);
        return 0;
      }
      if (tool === "read_subagent") {
        if (toolResponseFailed(devin.tool_response)) return 0;
        const terminalRead = matchSubagentReadTerminal(output);
        if (terminalRead !== null) {
          try {
            const entry = findSubagentInflight(
              projectDir,
              devin.session_id,
              terminalRead.agentId,
            );
            if (entry) {
              forwardSubagentStop(
                entry.agentType,
                terminalRead.agentId,
                terminalRead.message,
                isEmptySubagentReport(output),
              );
            }
          } catch (error) {
            recordHookDrop(
              projectDir,
              "log-subagent",
              `could not inspect the background-subagent in-flight ledger: ${errorMessage(error)}`,
            );
          }
          return 0;
        }
        if (!isSubagentReadPending(output)) {
          recordHookDrop(
            projectDir,
            "log-subagent",
            "unclassified read_subagent output",
          );
        }
        return 0;
      }
      return 0;
    }

    case "rebuild-stage-graph": {
      // exec PostToolUse → rewrite tool_name to Bash and pipe verbatim to
      // aidlc-rebuild-stage-graph.ts. Advisory.
      if (tool === "exec") {
        const rewritten = rewriteStdinToolName(rawInput, devin);
        runCore("aidlc-rebuild-stage-graph.ts", rewritten);
      }
      return 0;
    }

    case "validate-state": {
      // PostCompaction → pipe stdin verbatim to aidlc-validate-state.ts (the
      // core hook reads no stdin fields). Advisory.
      runCore("aidlc-validate-state.ts", rawInput);
      return 0;
    }

    case "continue-workflow": {
      // A foreground child's own Stop rides the parent's session inside the
      // dispatch (see the dispatch-window section): allow it without
      // consulting the workflow — a core decision:block would steer the
      // CHILD and spend the parent's block budget (S3 on 3000.11.3). The
      // window is deliberately not closed here; the dispatch's PostToolUse
      // closes it.
      const w = foregroundDispatchActive(devin.session_id);
      if (w) {
        recordHookTrace(
          projectDir,
          "continue-workflow",
          `a foreground subagent's own Stop inside run_subagent ${w.toolUseId} (${w.profile}); allowing it without consulting the workflow`,
        );
        return 0;
      }
      // Stop → pipe stdin verbatim to aidlc-continue-workflow.ts; forward
      // {"decision":"block","reason"} stdout + exit code verbatim (contract
      // identical on Devin; stop_hook_active is in stdin).
      const r = runCore("aidlc-continue-workflow.ts", rawInput);
      if (r.stdout) process.stdout.write(r.stdout);
      return r.code;
    }

    default:
      // Fail open.
      return 0;
  }
}

if (import.meta.main) {
  process.exit(await run(process.argv[2] ?? "", await Bun.stdin.text(), process.argv.slice(3)));
}
