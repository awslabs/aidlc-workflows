// PostToolUse hook (Bash matcher): Dispatch `aidlc-runtime.ts compile`
// after every transition-class audit emit.
//
// Fires after every Bash tool call from the agent. Filters cheaply on
// the command (classifyRuntimeCompileCommand in aidlc-lib.ts owns the
// allowlist). On match, tail-reads the LAST 3 blocks of this clone's own audit
// shard (a normal approve writes 3 audit rows in a single Bash call), regex-matches `**Event**:
// (GATE_APPROVED|STAGE_STARTED|STAGE_AWAITING_APPROVAL|AUDIT_MERGED|
// UNIT_MERGED|WORKFLOW_COMPLETED)` against any of them, and dispatches
// `aidlc-runtime.ts compile` on match.
//
// WORKFLOW_COMPLETED is in the transition set so the final-stage approve
// fires the compile (handleCompleteWorkflow in aidlc-state.ts ends its audit
// rows with WORKFLOW_COMPLETED - without it in the regex, the last 3 blocks
// would be PHASE_COMPLETED + PHASE_VERIFIED + WORKFLOW_COMPLETED, none in the
// transition set, and the runtime-graph would never record the final stage as
// approved).
//
// Recursion guard: `aidlc-runtime.ts` is excluded from the command-regex
// matcher set, AND MEMORY_EMPTY is not in the event-class regex. The
// compile's own audit emits cannot re-trigger the compile.
//
// Engine error relay: before the command filter, when this Bash call was one
// literal framework engine orchestrate invocation whose stdout is exactly the
// canonical `error` directive the engine emitted, the message is handed to the
// human byte for byte through the harness's hook-to-human channel (a
// `systemMessage` on Claude Code and Codex, a toast via the opencode plugin).
// On Claude Code and Codex the same line carries a PostToolUse
// `additionalContext` note telling the model the person has seen it; the
// Claude and Codex skills then add no copy of their own. It needs no workflow
// state: the engine errors before any intent exists too.
//
// Say-once note: when the setter switched a check of the person's off in their
// name from this chat, it left the order to say its lines once, with the lines
// (leaveSayOnceNote), instead of printing it where the tool panel draws it. The
// hook hands that note to the model as PostToolUse `additionalContext` once,
// on the chat's next shell call, the setter's own as a rule (sayOnceNoteLine),
// and never beside a relay line.
//
// Marked lines: where the host draws a hook's line to the person (Claude Code's
// interactive CLI, gateNoticesInBox), a line the engine owes the person that
// its writer marked `tool` (a move forward's) is taken from the chat's waiting
// lines and shown as a `systemMessage`, right under the shell call that made
// it, and the agent is handed nothing until the person's next message (the message hook hands it
// over then, changeShownPersonLines). In the terminal of Codex only the line on what a cut step
// goes without goes this way (linesAHookShows). Beside a relay line or a say-once note
// it waits for the chat's next shell call; elsewhere a step carries it. A line
// kept for the reply (a landing settled by hand, a plan closed) is this hook's
// only after the call that ends the turn in a question (a question the agent
// logs, one of the engine's own, or a Construction checkpoint's:
// showReplyLinesWithThisCall), but for the line a Unit's own box shows; otherwise the
// gate's box or the Stop hook shows it.

import { LONG_SUBPROCESS_TIMEOUT_MS } from "../tools/aidlc-runtime-budget.ts";
import { pendingPersonLinesPath } from "../tools/aidlc-record-core.ts";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  consumeCreationReceipt,
  clearSessionIntentUuid,
  isTrustedBindingSource,
  readSessionBinding,
  workflowParticipation,
  auditFilePath,
  auditShardBlocks,
  auditShards,
  classifyRuntimeCompileCommand,
  type ClaudeCodeHookInput,
  engineErrorRelayMessage,
  errorMessage,
  hookChildEnv,
  hookDebug,
  hooksHealthDir,
  writeHookStatusFile,
  isClaudeCodeHookInput,
  isoTimestamp,
  knownAuditShardName,
  listIntents,
  readAllAuditShards,
  readAppendOnlyFileNoFollowOrThrow,
  readSessionIntentUuid,
  recordHookDrop,
  resolveWorkflowSelection,
  resolveProjectDirFromHook,
  runtimeGraphPath,
  validSessionId,
  harnessDir,
  sayOnceNoteLine,
  writeEngineErrorRelay,
  writeSessionIntentHandoff,
  writeSessionBinding,
  writeSessionIntentUuid,
} from "../tools/aidlc-lib.ts";
import { aidlcEngineCommand } from "../tools/aidlc-runtime-paths.ts";


// intent-create runs before a workflow exists, so SessionStart cannot stamp that
// conversation yet. PostToolUse is the first boundary that carries both the
// exact host session_id and the successful creation result. Bind from that pair,
// never from the workspace-global `.current-session` marker: another
// pre-workflow conversation may have started more recently. A second creation
// moves binding and attribution to the created intent; the transient handoff
// receipt retains the prior UUID for the Stop-hook continuation boundary.
function bindCreatedIntentToInvokingSession(
  projectDir: string,
  parsed: ClaudeCodeHookInput,
): void {
  const sessionId = validSessionId(parsed.session_id);
  if (!sessionId) return;
  const command = parsed.tool_input?.command ?? "";
  const ideAuditMode = (parsed.tool_input?.source ?? "") === "ide-audit-sync";
  if (!ideAuditMode && !/(?:intent-create|intent\s+create)/.test(command)) return;

  let response = "";
  try {
    response =
      typeof parsed.tool_response === "string"
        ? parsed.tool_response
        : JSON.stringify(parsed.tool_response ?? "");
  } catch {
    return;
  }
  const match = response.match(
    /(?:Intent created:|Migrated flat workspace into intent:)\s*([A-Za-z0-9._-]+)\s+\(space:\s*([A-Za-z0-9._-]+)\)/,
  );
  if (!match) return;

  const [, dirName, space] = match;
  const created = listIntents(projectDir, space).find(
    (intent) => intent.dirName === dirName,
  );
  const existingUuid = readSessionIntentUuid(projectDir, sessionId);
  hookDebug(projectDir, "rebuild-stage-graph", "session-bind", {
    sessionId,
    dirName,
    space,
    resolvedUuid: created?.uuid ?? "",
    existingUuid: existingUuid ?? "",
  });
  if (!created?.uuid) return;
  // Hosts whose tool processes cannot name the session bind the creator here.
  // The response text alone proves nothing; the creation receipt intent create
  // left on this machine does, once. A binding intent create already wrote for
  // this record keeps its source.
  const source = consumeCreationReceipt(projectDir, space, dirName) ? "create" : "observed-create";
  const existing = readSessionBinding(projectDir, sessionId);
  // Unproven text cannot move a session that takes part in another record, by
  // any evidence participation accepts: its binding, handoff and stamp stay.
  if (
    source === "observed-create" &&
    existing !== null &&
    existing.intent !== null &&
    (existing.space !== space || existing.intent !== dirName) &&
    workflowParticipation(projectDir, {
      space: existing.space,
      intent: existing.intent,
      sessionId,
      binding: existing,
    }) === "participant"
  ) {
    return;
  }
  if (existing?.space !== space || existing.intent !== dirName || existing.source === undefined) {
    writeSessionBinding(projectDir, sessionId, space, dirName, source);
  }
  if (existingUuid && existingUuid !== created.uuid) {
    writeSessionIntentHandoff(projectDir, sessionId, existingUuid, created.uuid);
  }
  // A stamp joins the session on resume, so only a session this creation joined
  // is stamped; an observed creation clears the older stamp instead.
  const bound = readSessionBinding(projectDir, sessionId);
  if (bound?.intent === dirName && isTrustedBindingSource(bound.source)) {
    writeSessionIntentUuid(projectDir, sessionId, created.uuid);
  } else {
    clearSessionIntentUuid(projectDir, sessionId);
  }
}

// Both relay gates live in engineErrorRelayMessage (aidlc-lib.ts): one literal
// engine orchestrate command, and stdout that is exactly the canonical `error`
// directive. writeEngineErrorRelay decides per harness whether any channel
// would show the line; where none does, the skill's verbatim-print rule stands.
function relayEngineError(projectDir: string, parsed: ClaudeCodeHookInput): boolean {
  const message = engineErrorRelayMessage(
    parsed.tool_input?.command ?? "",
    parsed.tool_response,
  );
  if (message === null) return false;
  hookDebug(projectDir, "rebuild-stage-graph", "engine-error-relay", {
    bytes: Buffer.byteLength(message, "utf-8"),
  });
  return writeEngineErrorRelay(message);
}

// The setter's say-once note, taken by the chat's next shell call. A host that
// gets two lines from one hook reads neither, so it is never written beside a
// relay.
function handSayOnceNote(projectDir: string, parsed: ClaudeCodeHookInput): boolean {
  const line = sayOnceNoteLine(projectDir, parsed.session_id);
  if (line === null) return false;
  hookDebug(projectDir, "rebuild-stage-graph", "say-once-note");
  process.stdout.write(line);
  return true;
}

// The chat's marked lines (markedLinesMessage), taken before they are printed.
// A chat with no waiting-lines record loads nothing more; the record also keeps
// the lines a chat already heard, so one that has it loads the show each call.
async function showMarkedLines(projectDir: string, parsed: ClaudeCodeHookInput): Promise<void> {
  const chat = validSessionId(parsed.session_id);
  const record = chat ? pendingPersonLinesPath(projectDir, chat) : "";
  if (!record || !existsSync(record)) return;
  const { markedLinesMessage } = await import("../tools/aidlc-plan-approval-ask.ts");
  const line = markedLinesMessage(projectDir, parsed.session_id);
  if (line === null) return;
  hookDebug(projectDir, "rebuild-stage-graph", "marked-lines");
  process.stdout.write(line);
}

export async function run(input: string): Promise<number> {
const projectDir = resolveProjectDirFromHook(import.meta.url);
hookDebug(projectDir, "rebuild-stage-graph", "invoked");

// 1. TTY guard — exit cleanly when invoked outside a piped stdin context
//    (interactive shell, test harness running under `bash -x`).
if (process.stdin.isTTY) return 0;

// 2. Stdin parse — read JSON payload from Claude Code; exit on malformed.
let parsed: ClaudeCodeHookInput;
try {
  const raw: unknown = JSON.parse(input);
  if (!isClaudeCodeHookInput(raw)) return 0;
  parsed = raw;
} catch {
  return 0;
}
const command: string = parsed.tool_input?.command ?? "";

// 2b. Engine error relay - independent of runtime-graph compilation and of any
//     workflow state, so it runs before the command/audit filters below. An
//     orchestrate `next` is not a transition-class command and exits at the
//     next gate; its error directive must already have been relayed by then.
//     The setter's say-once note is not a transition either, and goes the
//     same way when no relay line was written; so do the chat's marked lines
//     when neither was.
if (!relayEngineError(projectDir, parsed) && !handSayOnceNote(projectDir, parsed)) {
  await showMarkedLines(projectDir, parsed);
}

// Session ownership is independent of runtime-graph compilation and must run
// before the command/audit filters below. Most intent-create calls are not
// transition-class commands, so they intentionally exit at the next gate.
bindCreatedIntentToInvokingSession(projectDir, parsed);

// 3. Command filter - only dispatch on the audit-emit-side seam for both
//    legacy tool-file commands and the `aidlc ...` grammar.
//    aidlc-runtime.ts / aidlc runtime is rejected explicitly (recursion guard
//    at the command level - a positive-only allowlist would let composites like
//    `{{INVOKE}} engine runtime compile && {{INVOKE}} engine state approve` through and
//    loop). aidlc-log.ts emits in-stage events (DECISION_RECORDED,
//    QUESTION_ANSWERED, REVIEW_REQUESTED, REVIEW_COMPLETED and the like), none
//    transition-class. aidlc-worktree.ts emits WORKTREE_* and
//    SWARM_SOURCE_MERGED events, none transition-class either.
//    `aidlc-orchestrate.ts report` is included because the conductor calls it
//    as the public transition surface; the state-tool emit happens in its
//    subprocess, which PostToolUse cannot see as a separate Bash command. The
//    report allowlist keeps that same public-transition surface.
// IDE audit-tail mode: Kiro IDE does not surface the shell command, so the
// command-based filter cannot run. The adapter sets source="ide-audit-sync" to
// signal "skip the command filter and gate purely on the audit tail" (steps
// 6-7). The audit-tail transition check is the real gate; the command filter is
// only a cheap pre-filter that needs a command string to work.
const ideAuditMode = (parsed.tool_input?.source ?? "") === "ide-audit-sync";
hookDebug(projectDir, "rebuild-stage-graph", "command-gate", { ideAuditMode, command: command.slice(0, 120) });
if (!ideAuditMode) {
  const commandDecision = classifyRuntimeCompileCommand(command);
  if (commandDecision === "reject") return 0;
  if (commandDecision === "pass") {
    hookDebug(projectDir, "rebuild-stage-graph", "exit: command not a transition tool");
    return 0;
  }
}

// 4. Audit read - every per-clone shard of the session's selected intent, for
//    the before-init exit (no audit yet -> ""), the heartbeat, and a clone that
//    has no runtime graph yet (step 7). Which rows the call wrote is step 6's.
const selection = resolveWorkflowSelection(projectDir, {
  sessionId: validSessionId(parsed.session_id) ?? undefined,
});
// A conversation that has not joined this workflow does not recompile its graph.
if (selection.intent !== null && workflowParticipation(projectDir, selection) !== "participant") return 0;
const space = selection.space;
const intent = selection.intent ?? undefined;
const audit = readAllAuditShards(projectDir, intent, space).replace(/\r\n/g, "\n");
if (audit.length === 0) {
  hookDebug(projectDir, "rebuild-stage-graph", "exit: audit empty");
  return 0;
}

// 5. Heartbeat — doctor reads this file's mtime to detect silent-hook failure.
//    Kept at the selected record's health dir (the heartbeat is a per-hook
//    liveness probe for that record); --doctor reads heartbeats through
//    hookLiveness in aidlc-lib.ts, which resolves the workflow's record.
const healthDir = hooksHealthDir(projectDir, intent, space);
writeHookStatusFile(healthDir, "rebuild-stage-graph.last", isoTimestamp());

// 6. Tail-read the last 3 blocks of this clone's own shard, where every row a
//    command writes lands (auditFilePath; a claimed Unit's local record when
//    claimed). The joined buffer above ends with whichever clone's shard sorts
//    last by name, which on a team clone is someone else's. Three covers a
//    normal approve's GATE_APPROVED + STAGE_COMPLETED + STAGE_STARTED in one
//    Bash call. Terminal-WORKFLOW approve writes 5 rows; the last 3 are
//    PHASE_COMPLETED + PHASE_VERIFIED + WORKFLOW_COMPLETED. A clone with no
//    clone id wrote no row, and the hook mints none.
const ownShardName = knownAuditShardName(projectDir);
let ownShard = "";
if (ownShardName !== null) {
  try {
    ownShard = readAppendOnlyFileNoFollowOrThrow(auditFilePath(projectDir, intent, space), "audit shard").toString("utf-8");
  } catch {
    // No shard of this clone's in the selected record: it wrote no row here.
  }
}
const last3 = auditShardBlocks(ownShard).slice(-3);

// 7. Event-class filter — recursion guard + scope filter combined.
//    A single Bash call can append multiple transition rows in one go
//    (approve emits GATE_APPROVED + STAGE_COMPLETED + STAGE_STARTED).
//    Any of the last 3 blocks may carry the transition.
//    STAGE_AWAITING_APPROVAL is in the set so the compile refreshes the
//    runtime-graph at gate-start — without it, the gate ritual reads a
//    stale memory_entries count snapshotted at STAGE_STARTED time
//    (before the orchestrator wrote any §13 entries).
//    runtime-graph.json is gitignored, so each clone builds its own: one that
//    has none yet compiles once from any shard's transition (a freshly pulled
//    team clone), and the graph then exists. A teammate's transition arrives
//    with a pull, in another clone's shard: one whose file is newer than the
//    graph and holds a transition compiles once, after which the graph is the
//    newer file. This clone's own shards (tracked, and a claimed Unit's local
//    record) are left out, so the person's own rows never recompile every call.
const transitionRegex = /^\*\*Event\*\*:[ \t]*(GATE_APPROVED|STAGE_STARTED|STAGE_AWAITING_APPROVAL|AUDIT_MERGED|UNIT_MERGED|WORKFLOW_COMPLETED)[ \t]*$/m;
const graphPath = runtimeGraphPath(projectDir, intent, space);
const pulledTransition = (graphMtime: number): boolean =>
  auditShards(projectDir, intent, space).some((shard) => {
    if (basename(shard) === ownShardName) return false;
    try {
      if (statSync(shard).mtimeMs <= graphMtime) return false;
      return transitionRegex.test(readAppendOnlyFileNoFollowOrThrow(shard, "audit shard").toString("utf-8"));
    } catch {
      return false;
    }
  });
let graphMtime: number | null = null;
try {
  graphMtime = statSync(graphPath).mtimeMs;
} catch {
  // No runtime-graph.json yet.
}
const hasTransition = last3.some((b) => transitionRegex.test(b)) ||
  (graphMtime === null ? transitionRegex.test(audit) : pulledTransition(graphMtime));
hookDebug(projectDir, "rebuild-stage-graph", "transition-gate", { hasTransition, last3count: last3.length });
// Nothing to do from this record's files: the Kiro IDE front gate skips the
// next shell command's call until one of them changes (the mark's name is
// aidlc-hook-front-gate.ts noopMarkName; the hook names it without importing).
const noop = (): number => {
  if (ideAuditMode) writeHookStatusFile(healthDir, "rebuild-stage-graph.noop", isoTimestamp());
  return 0;
};
if (!hasTransition) {
  hookDebug(projectDir, "rebuild-stage-graph", "exit: no transition in audit tail");
  return noop();
}

// 7b. Idempotency guard (IDE audit-tail mode only). On the CLI the command
//     filter (step 3) already bounds compiles to the one Bash call that emitted
//     the transition. In ide-audit-sync mode that filter is skipped, so the
//     transition sits in the tail across EVERY subsequent shell command — and
//     after WORKFLOW_COMPLETED the tail never changes again, which would make
//     every future shell command pay a blocking recompile forever. Bound it by
//     mtime: if runtime-graph.json is already at least as new as the newest
//     audit shard, the tail hasn't changed since the last compile — skip. A real
//     new transition bumps a shard's mtime past the graph and re-enables the
//     compile. Cheap stat calls; no new marker file.
if (ideAuditMode) {
  try {
    const graphMtime = statSync(runtimeGraphPath(projectDir, intent, space)).mtimeMs;
    let newestShard = 0;
    for (const shard of auditShards(projectDir, intent, space)) {
      try {
        const m = statSync(shard).mtimeMs;
        if (m > newestShard) newestShard = m;
      } catch {
        // shard vanished mid-read — ignore
      }
    }
    if (graphMtime >= newestShard) {
      hookDebug(projectDir, "rebuild-stage-graph", "skip: graph newer than audit (idempotent)", {
        graphMtime,
        newestShard,
      });
      return noop();
    }
  } catch {
    // runtime-graph.json absent (never compiled) → fall through and compile.
  }
}

// 8. Dispatch — sync subprocess. Hook waits for completion. On non-zero
//    exit, record the drop for `--doctor` to surface; never block the
//    parent Bash call (mirrors aidlc-write-audit-log.ts).
const runtimeTs = join(projectDir, harnessDir(), "tools", "aidlc-runtime.ts");
try {
  // Same reason as the Stop hook: a bare "bun" child never exists in a native
  // install, and spawnSync reports that as status null with an ENOENT error -
  // which the status check below cannot tell apart from a real failure.
  const [command, ...args] = aidlcEngineCommand(
    "runtime",
    ["compile"],
    runtimeTs,
  );
  const result = spawnSync(command, args, {
    cwd: projectDir,
    env: hookChildEnv(projectDir, parsed.session_id),
    timeout: LONG_SUBPROCESS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    recordHookDrop(
      projectDir,
      "rebuild-stage-graph",
      `exit ${result.status}: ${result.stderr?.toString() ?? ""}`
    );
  }
} catch (e) {
  recordHookDrop(projectDir, "rebuild-stage-graph", errorMessage(e));
}
return 0;
}

if (import.meta.main) {
  process.exit(await run(await Bun.stdin.text()));
}
import { spawnSync } from "node:child_process";
