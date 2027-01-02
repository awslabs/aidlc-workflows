// PostToolUse hook: Sync aidlc-state.md current stage.
//
// Two activation paths, distinguished by the payload:
//   1. Claude Code / Kiro CLI — a TaskUpdate carrying status + activeForm
//      "[slug]". Fires on transition to in_progress; the slug comes from the
//      activeForm suffix.
//   2. Kiro IDE — the IDE gives no task payload (toolArgs is empty), so the
//      adapter sends tool_input.source = "ide-audit-sync" and this hook reads
//      the latest STAGE_STARTED slug from the audit tail instead. Payload-free.
// In both cases the slug is reconciled into the state file via set-status.
// Receives JSON on stdin from the adapter / Claude Code.
import { existsSync } from "node:fs";
import {
  auditBlockField,
  type AuditShardEvent,
  gateStagesFromBlock,
  hookStandsOutside,
  enterHookWorkflow,
  type ClaudeCodeHookInput,
  getField,
  hookDebug,
  hooksHealthDir,
  writeHookStatusFile,
  isClaudeCodeHookInput,
  isoTimestamp,
  latestStartedStageSlug,
  maximalAttemptEvents,
  parseCheckboxes,
  readActiveDirectiveMarker,
  readAllAuditShards,
  readAuditShardEvents,
  readStateFile,
  resolveProjectDirFromHook,
  stateFilePath,
} from "../tools/aidlc-lib.ts";

// The utility tool is most of what this hook could load, and a call that moves
// nothing (a completed task, a task that names no stage) never needs it.
const loadUtility = () => import("../tools/aidlc-utility.ts");

// Whether Current Stage `stage` is where a Unit reopen moved the work back to,
// with no main-workflow STAGE_STARTED definitely after it. `aidlc-jump.ts
// reopen` marks its GATE_REJECTED rows `Moved From` only when it moved Current
// Stage back from a later stage, a move that writes no start of its own, so the
// latest start still names the stage the work left. Rows two clones wrote in
// the same second are unordered, and then the move holds.
function unitReopenMovedTo(rows: readonly AuditShardEvent[], stage: string): boolean {
  const moves = rows.filter((row) =>
    (row.event === "STAGE_STARTED" && !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:")) ||
    (row.event === "GATE_REJECTED" && auditBlockField(row.block, "Reopen") !== null &&
      (auditBlockField(row.block, "Moved From") ?? "") !== ""));
  return maximalAttemptEvents(moves).some((row) =>
    row.event === "GATE_REJECTED" && gateStagesFromBlock(row.block).includes(stage));
}

export async function run(input: string): Promise<number> {
  const projectDir = resolveProjectDirFromHook(import.meta.url);
  let payloadSession: unknown;
  try {
    payloadSession = (JSON.parse(input) as { session_id?: unknown }).session_id;
  } catch {
    // Missing/malformed payload: resolve without a payload session.
  }
  // A conversation that has not joined the selected workflow does not move its stage.
  const workflow = enterHookWorkflow(projectDir, payloadSession);
  try {
    if (hookStandsOutside(workflow)) return 0;
    return await syncStatus(input, projectDir);
  } finally {
    workflow.restore();
  }
}

async function syncStatus(input: string, projectDir: string): Promise<number> {
hookDebug(projectDir, "sync-workflow-state", "invoked");

// Read JSON from stdin. Exit cleanly if stdin is a TTY — no Claude Code JSON
// coming in this scenario (test / direct-run / debug-mode inherited stdin).
if (process.stdin.isTTY) return 0;

let parsed: ClaudeCodeHookInput;
try {
  const raw: unknown = JSON.parse(input);
  if (!isClaudeCodeHookInput(raw)) return 0;
  parsed = raw;
} catch {
  return 0;
}

// State file must exist (won't exist before handleInit runs)
const stateFile = stateFilePath(projectDir);
if (!existsSync(stateFile)) return 0;

// Resolve the target slug by activation path.
let slug = "";
const source = parsed.tool_input?.source ?? "";
if (source === "ide-audit-sync") {
  // Kiro IDE path: derive the current stage from the audit tail (payload-free).
  // This is a FORWARD-ONLY mirror: it may only nudge Current Stage toward the
  // latest STAGE_STARTED, never backward. Without the guards below, the last
  // STAGE_STARTED lingers after a stage completes (approve advances Current
  // Stage / finalize sets it to none + Status: Completed but emits no new
  // STAGE_STARTED), so a naive "audit != state → set-status" would resurrect a
  // finished stage — set-status forces Status: Running and flips the checkbox
  // back to in-progress. Guards, in order:
  const stateContent = readStateFile(projectDir);
  const status = (getField(stateContent, "Status") ?? "").trim();
  const current = (getField(stateContent, "Current Stage") ?? "").trim();
  const audit = readAllAuditShards(projectDir);
  const auditSlug = latestStartedStageSlug(audit);
  hookDebug(projectDir, "sync-workflow-state", "ide-audit-sync", { auditSlug, current, status });
  // Nothing to do from this record's files: the Kiro IDE front gate skips the
  // next shell command's call until one of them changes (the mark's name is
  // aidlc-hook-front-gate.ts noopMarkName; the hook names it without importing).
  const noop = (): number => {
    writeHookStatusFile(hooksHealthDir(projectDir), "sync-workflow-state.noop", isoTimestamp());
    return 0;
  };

  // (a) Only sync a live, running workflow. A completed/parked workflow (Status
  //     != Running) or a cleared pointer (Current Stage none/empty) is ahead of
  //     the audit tail by design — never rewind it.
  if (status !== "Running") return noop();
  if (current === "" || current === "none") return noop();
  // (b) No audit slug, or it already matches state → nothing to do.
  if (!auditSlug) return noop();
  if (current === auditSlug) return noop();
  // (c) Never sync BACKWARD: if the audit slug is a stage the workflow has
  //     already completed or skipped, the state is legitimately ahead of it
  //     (the stage finished; a newer STAGE_STARTED just wasn't the last row).
  //     Syncing would demote a done stage — refuse.
  const checkboxes = parseCheckboxes(stateContent);
  const auditCb = checkboxes.find((c) => c.slug === auditSlug);
  if (auditCb && (auditCb.state === "completed" || auditCb.state === "skipped")) {
    hookDebug(projectDir, "sync-workflow-state", "skip: audit slug already done/skipped", {
      auditSlug,
      auditState: auditCb.state,
    });
    return noop();
  }
  // (d) Current Stage is where a Unit reopen moved the work back to, after
  //     that start: the reopen writes no STAGE_STARTED of its own, so the last
  //     start names the stage the work left. Syncing would put Current Stage
  //     back on it while the Units redo their step. (e) does not cover it: the
  //     reopen is a shell command whose own state write retires the step that
  //     named it, and this runs right after it, before `next` issues the
  //     reopened step.
  if (unitReopenMovedTo(readAuditShardEvents(projectDir), current)) {
    hookDebug(projectDir, "sync-workflow-state", "skip: a Unit reopen after the last start", {
      auditSlug,
      current,
    });
    return noop();
  }
  // (e) The step the engine issued is still current, so Current Stage is where
  //     the engine put it for that step. The rule is statusSyncLeavesCursor's;
  //     asking it here leaves the state file untouched, so the front gate can
  //     skip the next command's call.
  const { statusSyncLeavesCursor } = await loadUtility();
  if (statusSyncLeavesCursor(stateContent, readActiveDirectiveMarker(projectDir, stateContent), auditSlug)) {
    hookDebug(projectDir, "sync-workflow-state", "skip: the issued step holds the cursor", {
      auditSlug,
      current,
    });
    return noop();
  }
  slug = auditSlug;
} else {
  // Claude Code / Kiro CLI path: TaskUpdate → in_progress with "[slug]" suffix.
  const status = parsed.tool_input?.status ?? "";
  if (status !== "in_progress") return 0;
  const activeForm: string = parsed.tool_input?.activeForm ?? "";
  if (!activeForm) return 0;
  const slugMatch = activeForm.match(/\[([a-z][a-z0-9-]*)\]$/);
  if (!slugMatch) return 0;
  // The step in hand belongs to an isolated `--single` run: its plan step names
  // that run, not the workflow's place. It writes nothing of the workflow's even
  // on Current Stage's own stage, where statusSyncLeavesCursor holds nothing.
  if (readActiveDirectiveMarker(projectDir, readStateFile(projectDir))?.single === true) return 0;
  slug = slugMatch[1];
}

const healthDir = hooksHealthDir(projectDir);
writeHookStatusFile(healthDir, "sync-workflow-state.last", isoTimestamp());

// Update state through the shared implementation; the hook owns this mutation.
hookDebug(projectDir, "sync-workflow-state", "set-status", { slug });
const { setStatus } = await loadUtility();
try {
  setStatus(projectDir, { stage: slug });
} catch (error) {
  hookDebug(projectDir, "sync-workflow-state", "set-status failed", {
    error: error instanceof Error ? error.message : String(error),
  });
}
return 0;
}

if (import.meta.main) {
  process.exit(await run(await Bun.stdin.text()));
}
