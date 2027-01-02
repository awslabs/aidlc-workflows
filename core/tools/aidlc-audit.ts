import { spawnSync } from "node:child_process";
import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS, LONG_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { aidlcDispatcherInvocation } from "./aidlc-runtime-paths.ts";
import { offerStep } from "./aidlc-source-words.ts";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { unitBuildLog, type WorkflowSelection } from "./aidlc-record-core.ts";
import {
  acquireAuditLock,
  addPendingPersonLines,
  assertNoSymlinkInChainOrThrow,
  auditFilePath,
  withAuditLock,
  auditBlockField,
  auditShardBlocks,
  auditShardHostSegment,
  readActiveAuditShardEvents,
  UNTRUSTED_AUDIT_NOTICE,
  sortAttemptEvents,
  attemptEventIsCrossShardTied,
  BoltIdentityError,
  claimAttemptFields,
  cloneIdFileContent,
  cloneIdPath,
  ensureWorkspaceEngineFolder,
  ENGINE_DIR,
  entrySkillInvocation,
  errorMessage,
  GIT_PLATFORM_ARGS,
  hasUnsafeSingleLineCharacter,
  isoTimestamp,
  isReadOnlyEngineProbe,
  markPersonLineHeardThisTurn,
  mergeReviewRecordsFromDelta,
  parseFieldArgs,
  holdsAuditLock,
  readAppendOnlyFileNoFollowOrThrow,
  readApplicableTeamUnitScopeStamp,
  pendingPersonLines,
  personLineHeardThisTurn,
  redactProjectDirPrefix,
  relativeRecordDir,
  readRegularFileNoFollowOrThrow,
  refuseEngineObserverWrite,
  releaseAuditLock,
  requireLiveClaimForTeamUnit,
  resolveBoltIdentity,
  resolveInvokingSessionId,
  resolveProjectDir,
  resolveWorkflowSelection,
  stateFilePathForSelection,
  type EmitErrorMessage,
  validateBoltSlug,
  validSessionId,
  validateLiveUnitScope,
  worktreeClaimBoundaryMatches,
  worktreeAuditFilePath,
  worktreeDocsDir,
  writeBufferAtomic,
} from "./aidlc-lib.ts";

// --- Canonical event types (the parity tests derive the count from this set) ---
// See docs/reference/12-state-machine.md for the state transitions that emit each event.

const VALID_EVENT_TYPES = new Set([
  // Stage lifecycle
  "STAGE_STARTED",
  "STAGE_AWAITING_APPROVAL",
  "STAGE_REVISING",
  "STAGE_COMPLETED",
  "STAGE_JUMPED",
  "STAGE_SKIPPED",
  // A finished stage AI-DLC itself now does differently: the row carries its
  // receipt for the new definition (aidlc-validity.ts).
  "STAGE_DEFINITION_CHANGED",
  // A finished stage's own documents changed before the person's next message
  // after the one that approved it: the row carries its receipt for the files
  // as they are (aidlc-validity.ts).
  "STAGE_OUTPUT_AMENDED",
  // A code-producing stage's source-work check found no new code where it
  // looked, and what it did: the agent's first report refused, the approval
  // question put to the person, or Guard Policy off standing aside.
  "SOURCE_WORK_NOT_FOUND",
  "SHARED_INPUT_AMENDED",
  // Phase lifecycle
  "PHASE_STARTED",
  "PHASE_COMPLETED",
  "PHASE_VERIFIED",
  "PHASE_SKIPPED",
  // Workflow lifecycle
  "WORKFLOW_STARTED",
  "WORKFLOW_COMPLETED",
  "WORKFLOW_PARKED",
  "WORKFLOW_UNPARKED",
  "WORKFLOW_ARCHIVED",
  "WORKFLOW_UNARCHIVED",
  // A record an earlier State Version wrote, brought up in place by the
  // engine's state read (aidlc-state-upgrade.ts).
  "STATE_UPGRADED",
  "INTENT_REPOS_CHANGED",
  "INTENT_CHECKOUTS_CHANGED",
  // Written to the space's own shard, since the work's own goes with it.
  "INTENT_DELETED",
  // Session events (hook-owned)
  "SESSION_STARTED",
  "SESSION_RESUMED",
  "SESSION_COMPACTED",
  "SESSION_ENDED",
  // Human presence (hook-owned): one event per real human prompt turn. The
  // approval/interview gate requires a HUMAN_TURN appended AFTER the last gate
  // resolution (in ledger order) before it commits.
  "HUMAN_TURN",
  // Hook-owned, never a human turn: a prompt the host made for the agent (a
  // workflow notice, a background task's notice, a brief) reached the
  // prompt-submit seam and was not counted as the person's turn. One that names
  // a Message Id takes back the HUMAN_TURN of that message (a Claude Code
  // wake-up, settled once its own row was on record: settleClaudeTurns).
  "HOST_TURN",
  // Initialization events (fire IN ADDITION TO STAGE_COMPLETED)
  "WORKSPACE_SCAFFOLDED",
  "WORKSPACE_SCANNED",
  "WORKSPACE_INITIALISED",
  // User interaction
  "DECISION_RECORDED",
  "GATE_APPROVED",
  "GATE_REJECTED",
  "QUESTION_ANSWERED",
  // Hook-owned: a question box closed with no answer (Codex's runs out).
  "QUESTION_UNANSWERED",
  // Hook-owned: what a question box carried back, question by question.
  "QUESTION_REPLIED",
  // Engine-owned: the person sent their words to separate new work or a
  // reshape, so they answer no question the work in progress has open.
  "REQUEST_ROUTED",
  // Engine-owned: an engine question with no row of its own when asked (the
  // code plan question, the questions `next` asks), and an open question shown
  // in a chat it was not shown in before, each with its Question Id.
  "QUESTION_ASKED",
  "QUESTION_SHOWN",
  "SUMMARY_CONFIRMATION_RECORDED",
  "VERIFICATION_COMMAND_RECORDED",
  "CONSTRUCTION_POLICY_RECORDED",
  "CHECKPOINT_VERIFICATION_RECORDED",
  "PLAN_APPROVAL_RECORDED",
  // Break-glass: the human typed the override phrase and the conductor ran
  // `answer --override`; the receipt binds to content and attempt only.
  // Emitted by aidlc-log.ts beside PLAN_APPROVAL_RECORDED (Override: yes).
  "PLAN_APPROVAL_OVERRIDDEN",
  // Plan approval was off, so the engine built the plan without asking.
  "PLAN_APPROVAL_SKIPPED",
  // Reviewer step (§12a) — REVIEW_REQUESTED on dispatch, REVIEW_COMPLETED when
  // a verdict is read. Emitted by the tool actor `aidlc-log.ts review`. A
  // reviewer-bearing stage cannot complete without a terminal REVIEW_COMPLETED
  // in its audit tail (enforced by aidlc-state.ts in approve, advance, finalize,
  // and complete-workflow).
  "REVIEW_REQUESTED",
  "REVIEW_COMPLETED",
  // Ordered pipeline-link receipt. Emitted only by aidlc-log.ts link after a
  // declared link returns; completion guards require the full current-attempt
  // chain before a pipeline stage may enter or resolve approval.
  "PIPELINE_LINK_COMPLETED",
  // Unit-of-work lifecycle on INLINE per-unit Construction stages (for_each:
  // unit-of-work, mode: inline) — emitted by `aidlc-state.ts unit
  // start|pause|resume|complete`. UNIT_COMPLETED is the completion receipt the
  // engine's coverage walk prefers over bare artifact existence (artifacts are
  // evidence checked AT the receipt, never the transition itself); UNIT_PAUSED
  // carries Reason + Next Action so a resumed session lands on the exact
  // checkpoint. The autonomous swarm path keeps its own SWARM_UNIT_* ledger.
  // UNIT_SKIPPED is the unit-major conditional skip of one (stage, Unit),
  // emitted only through `aidlc-orchestrate.ts report --result skipped --unit`.
  "UNIT_STARTED",
  "UNIT_PAUSED",
  "UNIT_RESUMED",
  "UNIT_COMPLETED",
  "UNIT_SKIPPED",
  // Artifact events (hook-emitted)
  "ARTIFACT_CREATED",
  "ARTIFACT_UPDATED",
  "ARTIFACT_REUSED",
  // Subagent (hook-emitted)
  "SUBAGENT_DISPATCHED",
  "SUBAGENT_COMPLETED",
  // Advisory, never a HUMAN_TURN: a Copilot prompt arrived right after a
  // subagent started in that chat and matched no recorded subagent brief.
  "SUBAGENT_PROMPT_UNMATCHED",
  // No longer written: earlier releases had the plan-approval guard record a
  // reviewer dispatch whose brief already carried a rendered verdict line. The
  // reviewer now says so itself (`**Verdict Dictated:**` in its review file,
  // recorded on REVIEW_COMPLETED). Kept registered so audits and worktree
  // deltas written before still read and merge (validateMergeDelta refuses an
  // unknown event).
  "REVIEW_VERDICT_DICTATED",
  // Reviewer read-scope enforcement (hook-emitted): a per-unit reviewer's
  // tool call was refused for reaching into sibling units' construction/ paths.
  "REVIEWER_SCOPE_BLOCKED",
  // Terminal-receipt write-freeze enforcement (hook-emitted): a declared
  // produces-artifact write was refused because it would invalidate a fresh
  // READY review receipt before the gate (stage-protocol-reviewer §12a terminal
  // ordering). No bracket characters in this comment: t47 slices the array
  // literal at the first closing bracket after the const name.
  "REVIEW_FREEZE_BLOCKED",
  // Plan-approval ordering enforcement (hook-emitted): a code-generation
  // developer-agent dispatch was refused because no unit had an approved
  // code-generation plan on disk (stage Steps 2-3 must precede Step 4).
  "PLAN_APPROVAL_BLOCKED",
  "STATE_TRANSITION_BLOCKED",
  "STAGE_RULES_BLOCKED",
  // A system package install nobody asked for (hook-emitted): held until the
  // person says so (BLOCKED), and run with their turn standing behind it
  // (ALLOWED, naming their message). REQUESTED: the agent named the message
  // that asked for the packages (`log install`).
  "SYSTEM_INSTALL_BLOCKED",
  "SYSTEM_INSTALL_ALLOWED",
  // Where nothing is built at Code Generation (a Unit's approved build, the
  // lead's project waiting on the teams), a change let through on the person's
  // turn, naming their message (hook-emitted); and a collaborator sent again on
  // it that replaced the file of one that had not reported back.
  "ASKED_CHANGE_ALLOWED",
  "SYSTEM_INSTALL_REQUESTED",
  // The message the agent named as asking for a change to a Unit built and
  // approved, which that approval spent (`log change`): the guard's twin of
  // SYSTEM_INSTALL_REQUESTED.
  "UNIT_CHANGE_REQUESTED",
  // A guard's deterministic off-switch was set while a workflow existed, so a
  // tool call passed without enforcement. One row per streak: the hook appends
  // only when the newest row in its shard is not already this event.
  "GUARD_DISABLED",
  // DocumentKB (emitters wired by aidlc-knowledge.ts onboard/sync/associate).
  // The customer-document store is a SPACE-level object, so all three land in
  // the space-level audit shard even when the document is intent-scoped -- a
  // scope change must never split one document's history across two shards.
  "DOCUMENT_INDEXED",
  "DOCUMENT_UPDATED",
  "DOCUMENT_REMOVED",
  // Health/system
  "HEALTH_CHECKED",
  "SCOPE_DETECTED",
  "SCOPE_CHANGED",
  // User-driven plugin selection changes enabled graph/scope surfaces.
  "PLUGIN_SELECTION_CHANGED",
  "DEPTH_CHANGED",
  "TEST_STRATEGY_CHANGED",
  // Per-run review-class override changed (config-change --review). The
  // effective class each stage runs at is resolved at directive emission.
  "REVIEW_CLASS_CHANGED",
  // Guard Policy (formerly Change Control): config-change/scope-change set the
  // per-intent value (GUARD_POLICY_SET; CHANGE_CONTROL_SET is the retired name
  // still read from older ledgers), and governed checkpoints observe memory
  // changes or accept changed input. GUARD_RESTORED is the per-run fence switch
  // going back on; GUARD_DISABLED (above) is it going off.
  "GUARD_POLICY_SET",
  "CHANGE_CONTROL_SET",
  "CHANGE_ACCEPTED",
  "GUARD_RESTORED",
  // A fence let an action through instead of refusing it, because the fence was
  // lowered: for this piece of work by the guard policy word or the human's own
  // switch, or machine-wide by its environment kill switch (GUARD_FENCE_ENV in
  // aidlc-lib.ts). The row IS the evidence that stands in for the refusal; its
  // Authority field records who was working, not what lowered the fence.
  "GUARD_STOOD_ASIDE",
  // Per-intent ceremony settings, emitted by utility config-change/scope-change.
  "CEREMONY_SET",
  // Adaptive composer: an in-flight plan re-shape (pending-stage suffix flips
  // via the recompose verb). Emitted by aidlc-utility.ts handleRecompose.
  "RECOMPOSED",
  // The person said the work is a new project or existing code: the folder
  // rescanned and the type recorded as theirs. Emitted by aidlc-utility.ts
  // handleReclassify.
  "WORKSPACE_RECLASSIFIED",
  // A piece of work's plan kept as a reusable scope. Emitted by
  // aidlc-utility.ts handleScopeSave.
  "SCOPE_SAVED",
  // Jump events owned by STAGE_JUMPED — JUMP_COMPLETED was deleted as a
  // redundant alias.
  // Error/Recovery
  "ERROR_LOGGED",
  "RECOVERY_COMPLETED",
  // The Copilot adapter could not find or trust its coordination record for an
  // AI-DLC command, so it let the command reach the engine, which answers from
  // disk, instead of refusing it. Advisory; it never carries the command text.
  "COORDINATION_STOOD_ASIDE",
  // Construction Bolt execution
  "BOLT_STARTED",
  "BOLT_COMPLETED",
  "BOLT_FAILED",
  "AUTONOMY_MODE_SET",
  "UNIT_OWNERSHIP_SET",
  "UNITS_ASSIGNED",
  "UNIT_TAKEN_IN",
  "UNIT_PUSHED",
  "UNIT_GATE_RHYTHM_SET",
  "LEAD_SIGN_OFF_SET",
  "LEAD_HERE_SET",
  "CONSTRUCTION_POLICY_SET",
  "UNIT_MERGED",
  "UNIT_SENT_BACK",
  "UNIT_MERGE_TAKEN_BACK",
  // Worktree lifecycle:
  //   WORKTREE_* emitted by aidlc-worktree.ts
  //   STATE_*    emitted by aidlc-state.ts state-fork/state-merge
  //   AUDIT_*    emitted by audit-fork/audit-merge handlers below
  "WORKTREE_CREATED",
  "WORKTREE_MERGED",
  "WORKTREE_DISCARDED",
  "STATE_FORKED",
  "STATE_MERGED",
  "AUDIT_FORKED",
  "AUDIT_MERGED",
  // Practices (stage events + runtime events)
  "PRACTICES_DISCOVERED",
  "PRACTICES_AFFIRMED",
  "PRACTICES_OVERRIDE",
  "PRACTICES_SECTION_EMPTY",
  // Merge Dispatch (emitter wired via aidlc-bolt.ts dispatch-event)
  "MERGE_DISPATCH_INVOKED",
  "MERGE_DISPATCH_RETURNED",
  "MERGE_DISPATCH_FALLBACK",
  // Sensors (emitters wired by sensor dispatcher for SENSOR_*; doctor for
  // GUARDRAIL_LOADED)
  "SENSOR_FIRED",
  "SENSOR_PASSED",
  "SENSOR_FAILED",
  // A check whose script crashed, could not start or gave no verdict.
  "SENSOR_COULD_NOT_RUN",
  "SENSOR_BUDGET_OVERRIDE",
  "GUARDRAIL_LOADED",
  // Learning Loop (MEMORY_EMPTY emitter wired by aidlc-runtime.ts compile;
  // RULE_LEARNED + SENSOR_PROPOSED emitters wired by aidlc-learnings.ts persist)
  "MEMORY_EMPTY",
  "RULE_LEARNED",
  "SENSOR_PROPOSED",
  // Swarm lifecycle — all emit from the swarm referee aidlc-swarm.ts (the
  // per-Unit pair + batch tally from `finalize`; SWARM_STARTED + SWARM_DEGRADED
  // from `prepare`). See CHANGELOG + audit-format.md.
  "SWARM_STARTED",
  "SWARM_UNIT_CONVERGED",
  "SWARM_SOURCE_MERGED",
  "SWARM_UNIT_FAILED",
  "SWARM_BATON_RETURNED",
  "SWARM_COMPLETED",
  "SWARM_DEGRADED",
  // The person asked for files in the main checkout to change while the Units
  // are built in parallel: `aidlc-swarm.ts allow-change` records them with the
  // message they asked in, and the guard and the landings read it.
  "MAIN_CHECKOUT_CHANGE_ALLOWED",
  // The person asked a second chat to build a side-by-side batch another chat
  // started: `aidlc-swarm.ts take-over` records it with the message they asked
  // in, and `next` hands the batch to that chat from then on.
  "SWARM_TAKEN_OVER",
  // Commit provenance -- emitted only by `aidlc-attest.ts anchor`: a workspace
  // commit observed to land reviewed unit claims. Enrichment ONLY: attest
  // resolve derives attribution purely from committed receipts + evidence and
  // never reads these anchors, so an unanchored manual commit still resolves.
  "SOURCE_COMMITTED",
]);

// The hook-owned session events above: a host's chat starting, resuming,
// compacting or ending. They are the host's bookkeeping, never an act on what
// the person said (latestOwnRow in aidlc-unit.ts reads past them).
export const SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "SESSION_STARTED", "SESSION_RESUMED", "SESSION_COMPACTED", "SESSION_ENDED",
]);
// --- Event type to human-readable heading ---

const EVENT_HEADINGS: Record<string, string> = {
  STAGE_STARTED: "Stage Start",
  STAGE_AWAITING_APPROVAL: "Stage Awaiting Approval",
  STAGE_REVISING: "Stage Revising",
  STAGE_COMPLETED: "Stage Completion",
  STAGE_DEFINITION_CHANGED: "Stage Definition Changed",
  STAGE_OUTPUT_AMENDED: "Stage Output Amended",
  SOURCE_WORK_NOT_FOUND: "Source Work Not Found",
  SHARED_INPUT_AMENDED: "Shared Input Amended",
  STAGE_JUMPED: "Stage Jump",
  STAGE_SKIPPED: "Stage Skip",
  PHASE_STARTED: "Phase Start",
  PHASE_COMPLETED: "Phase Completion",
  PHASE_VERIFIED: "Phase Verification",
  PHASE_SKIPPED: "Phase Skip",
  WORKFLOW_STARTED: "Workflow Start",
  WORKFLOW_COMPLETED: "Workflow Completion",
  WORKFLOW_PARKED: "Workflow Parked",
  WORKFLOW_UNPARKED: "Workflow Unparked",
  WORKFLOW_ARCHIVED: "Workflow Archived",
  WORKFLOW_UNARCHIVED: "Workflow Unarchived",
  STATE_UPGRADED: "State Upgraded",
  INTENT_REPOS_CHANGED: "Intent Repos Changed",
  INTENT_CHECKOUTS_CHANGED: "Intent Checkouts Changed",
  INTENT_DELETED: "Intent Deleted",
  SESSION_STARTED: "Session Start",
  SESSION_RESUMED: "Session Resume",
  SESSION_COMPACTED: "Session Compacted",
  SESSION_ENDED: "Session End",
  HUMAN_TURN: "Human Turn",
  HOST_TURN: "Host Turn",
  WORKSPACE_SCAFFOLDED: "Workspace Scaffolded",
  WORKSPACE_SCANNED: "Workspace Scanned",
  WORKSPACE_INITIALISED: "Workspace Initialised",
  DECISION_RECORDED: "Decision Recorded",
  GATE_APPROVED: "Gate Approved",
  GATE_REJECTED: "Gate Rejected",
  QUESTION_ANSWERED: "Question Answered",
  QUESTION_UNANSWERED: "Question Unanswered",
  QUESTION_REPLIED: "Question Replied",
  QUESTION_ASKED: "Question Asked",
  QUESTION_SHOWN: "Question Shown",
  REQUEST_ROUTED: "Request Routed",
  SUMMARY_CONFIRMATION_RECORDED: "Summary Confirmation Recorded",
  VERIFICATION_COMMAND_RECORDED: "Verification Command Recorded",
  CONSTRUCTION_POLICY_RECORDED: "Construction Policy Recorded",
  CHECKPOINT_VERIFICATION_RECORDED: "Checkpoint Verification Recorded",
  PLAN_APPROVAL_RECORDED: "Plan Approval Recorded",
  PLAN_APPROVAL_OVERRIDDEN: "Plan Approval Overridden",
  PLAN_APPROVAL_SKIPPED: "Plan Approval Skipped",
  REVIEW_REQUESTED: "Review Requested",
  REVIEW_COMPLETED: "Review Completed",
  PIPELINE_LINK_COMPLETED: "Pipeline Link Completed",
  UNIT_STARTED: "Unit Started",
  UNIT_PAUSED: "Unit Paused",
  UNIT_RESUMED: "Unit Resumed",
  UNIT_COMPLETED: "Unit Completed",
  UNIT_SKIPPED: "Unit Skipped",
  ARTIFACT_CREATED: "Artifact Created",
  ARTIFACT_UPDATED: "Artifact Updated",
  ARTIFACT_REUSED: "Artifact Reused",
  SUBAGENT_DISPATCHED: "Subagent Dispatched",
  SUBAGENT_COMPLETED: "Subagent Completed",
  SUBAGENT_PROMPT_UNMATCHED: "Subagent Prompt Unmatched",
  REVIEW_VERDICT_DICTATED: "Review Verdict Dictated",
  REVIEWER_SCOPE_BLOCKED: "Reviewer Scope Blocked",
  REVIEW_FREEZE_BLOCKED: "Review Freeze Blocked",
  PLAN_APPROVAL_BLOCKED: "Plan Approval Blocked",
  STATE_TRANSITION_BLOCKED: "State Transition Blocked",
  STAGE_RULES_BLOCKED: "Stage Rules Blocked",
  SYSTEM_INSTALL_BLOCKED: "System Install Blocked",
  SYSTEM_INSTALL_ALLOWED: "System Install Allowed",
  ASKED_CHANGE_ALLOWED: "Asked Change Allowed",
  SYSTEM_INSTALL_REQUESTED: "System Install Requested",
  UNIT_CHANGE_REQUESTED: "Unit Change Requested",
  GUARD_DISABLED: "Guard Disabled",
  DOCUMENT_INDEXED: "Document Indexed",
  DOCUMENT_UPDATED: "Document Updated",
  DOCUMENT_REMOVED: "Document Removed",
  HEALTH_CHECKED: "Health Check",
  SCOPE_DETECTED: "Scope Detection",
  SCOPE_CHANGED: "Scope Change",
  PLUGIN_SELECTION_CHANGED: "Plugin Selection Change",
  DEPTH_CHANGED: "Depth Change",
  TEST_STRATEGY_CHANGED: "Test Strategy Change",
  REVIEW_CLASS_CHANGED: "Review Class Change",
  GUARD_POLICY_SET: "Guard Policy Set",
  CHANGE_CONTROL_SET: "Change Control Set",
  CHANGE_ACCEPTED: "Change Accepted",
  GUARD_RESTORED: "Guard Restored",
  GUARD_STOOD_ASIDE: "Guard Stood Aside",
  CEREMONY_SET: "Ceremony Set",
  RECOMPOSED: "Plan Recomposed",
  WORKSPACE_RECLASSIFIED: "Workspace Reclassified",
  SCOPE_SAVED: "Scope Saved",
  ERROR_LOGGED: "Error Logged",
  RECOVERY_COMPLETED: "Recovery Completed",
  COORDINATION_STOOD_ASIDE: "Coordination Stood Aside",
  BOLT_STARTED: "Bolt Started",
  BOLT_COMPLETED: "Bolt Completed",
  BOLT_FAILED: "Bolt Failed",
  AUTONOMY_MODE_SET: "Autonomy Mode Set",
  UNIT_OWNERSHIP_SET: "Unit Ownership Set",
  UNITS_ASSIGNED: "Units Assigned",
  UNIT_TAKEN_IN: "Unit Taken In",
  UNIT_PUSHED: "Unit Pushed",
  UNIT_GATE_RHYTHM_SET: "Unit Gate Rhythm Set",
  LEAD_SIGN_OFF_SET: "Lead Sign-off Set",
  LEAD_HERE_SET: "Lead Here Set",
  CONSTRUCTION_POLICY_SET: "Construction Policy Set",
  UNIT_MERGED: "Unit Merged",
  UNIT_SENT_BACK: "Unit Sent Back",
  UNIT_MERGE_TAKEN_BACK: "Unit Merge Taken Back",
  WORKTREE_CREATED: "Worktree Created",
  WORKTREE_MERGED: "Worktree Merged",
  WORKTREE_DISCARDED: "Worktree Discarded",
  STATE_FORKED: "State Forked",
  STATE_MERGED: "State Merged",
  AUDIT_FORKED: "Audit Forked",
  AUDIT_MERGED: "Audit Merged",
  PRACTICES_DISCOVERED: "Practices Discovered",
  PRACTICES_AFFIRMED: "Practices Affirmed",
  PRACTICES_OVERRIDE: "Practices Override",
  PRACTICES_SECTION_EMPTY: "Practices Section Empty",
  MERGE_DISPATCH_INVOKED: "Merge Dispatch Invoked",
  MERGE_DISPATCH_RETURNED: "Merge Dispatch Returned",
  MERGE_DISPATCH_FALLBACK: "Merge Dispatch Fallback",
  SENSOR_FIRED: "Sensor Fired",
  SENSOR_PASSED: "Sensor Passed",
  SENSOR_FAILED: "Sensor Failed",
  SENSOR_COULD_NOT_RUN: "Sensor Could Not Run",
  SENSOR_BUDGET_OVERRIDE: "Sensor Budget Override",
  GUARDRAIL_LOADED: "Guardrail Loaded",
  MEMORY_EMPTY: "Memory Empty",
  RULE_LEARNED: "Rule Learned",
  SENSOR_PROPOSED: "Sensor Proposed",
  SWARM_STARTED: "Swarm Started",
  SWARM_UNIT_CONVERGED: "Swarm Unit Converged",
  SWARM_SOURCE_MERGED: "Swarm Source Merged",
  MAIN_CHECKOUT_CHANGE_ALLOWED: "Main Checkout Change Allowed",
  SWARM_TAKEN_OVER: "Swarm Taken Over",
  SWARM_UNIT_FAILED: "Swarm Unit Failed",
  SWARM_BATON_RETURNED: "Swarm Baton Returned",
  SWARM_COMPLETED: "Swarm Completed",
  SWARM_DEGRADED: "Swarm Degraded",
  SOURCE_COMMITTED: "Source Committed",
};

// --- Helpers ---

function jsonSuccess(data: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(data)}\n`);
}

function jsonError(message: string): never {
  process.stderr.write(`${JSON.stringify({ error: message })}\n`);
  process.exit(1);
}

const CLI_RESERVED_EVENT_TYPES = new Set([
  "HUMAN_TURN",
  // Hook-owned like HUMAN_TURN: only the hook that saw the host's prompt, or
  // settleClaudeTurns reading Claude Code's own row for a turn the hook could
  // not yet tell apart (aidlc-claude-turn-origin.ts), may say a turn was the host's.
  "HOST_TURN",
  // Hook-owned like HUMAN_TURN: it spends a person's turn, so only the hook
  // that saw the empty question box may write it.
  "QUESTION_UNANSWERED",
  // Hook-owned too: it is the person's own reply, so only the hook that saw
  // the question box may write it.
  "QUESTION_REPLIED",
  // Hook-owned like HUMAN_TURN: it says an agent finished, and a review's
  // verdict reads its absence as "no reviewer finished" (#2427), so only the
  // SubagentStop hook that saw the host's completion may write it.
  "SUBAGENT_COMPLETED",
  // Its pair: the record that a helper was sent, which a completion closes, so
  // only the hooks that saw the dispatch may write it.
  "SUBAGENT_DISPATCHED",
  "SUMMARY_CONFIRMATION_RECORDED",
  "VERIFICATION_COMMAND_RECORDED",
  "CONSTRUCTION_POLICY_RECORDED",
  "CHECKPOINT_VERIFICATION_RECORDED",
  "PLAN_APPROVAL_RECORDED",
  "PLAN_APPROVAL_OVERRIDDEN",
  "PLAN_APPROVAL_SKIPPED",
  "ARTIFACT_CREATED",
  "ARTIFACT_UPDATED",
  "ARTIFACT_REUSED",
  "REVIEW_REQUESTED",
  "REVIEW_COMPLETED",
  "PIPELINE_LINK_COMPLETED",
]);

function refuseReservedCliEvent(eventType: string): void {
  if (CLI_RESERVED_EVENT_TYPES.has(eventType)) {
    jsonError(
      `${eventType} is reserved for its owning hook/tool and cannot be appended through the public audit CLI.`,
    );
  }
}

function refuseReservedCliBatch(entriesJson: string): void {
  try {
    const entries = JSON.parse(entriesJson) as unknown;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        "eventType" in entry &&
        typeof entry.eventType === "string"
      ) {
        refuseReservedCliEvent(entry.eventType);
      }
    }
  } catch {
    // The normal append-batch parser owns malformed-JSON diagnostics.
  }
}

// --- Subcommand: append ---

export interface AuditEntryInput {
  eventType: string;
  fields: Record<string, string>;
}

// Authority-bearing events: rows the engine's guards read as authorization
// evidence — completed-stage receipts (validity routing), human presence
// (humanActedSinceGate), gate resolutions, interview
// answers (one-answer-per-human-turn), reviewer receipts
// (verifyReviewerPrecondition), swarm attempt/convergence (the finalize and
// artifact-guard boundaries), and the autonomy grant. Each has exactly one owning emitter that
// reaches appendAuditEntry through the library import (hooks, aidlc-state,
// aidlc-log, aidlc-swarm, aidlc-bolt), except HOST_TURN, which the human-turn
// hook and settleClaudeTurns (aidlc-claude-turn-origin.ts) write from the one
// decider of who started a Claude Code turn (claudeTranscriptOrigin). The public CLI refuses them so a
// conductor cannot mint authority it does not have; everything else stays
// CLI-appendable as the diagnostic escape hatch. Test fixtures that simulate
// the owning emitters set AIDLC_ALLOW_DIRECT_AUDIT_EVENTS=1 (the same escape
// idiom as AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS in aidlc-state.ts).
export const CLI_PROTECTED_EVENT_TYPES = new Set([
  "STAGE_COMPLETED",
  // unarchive puts a deleted work's row back from it.
  "INTENT_DELETED",
  // Its Stages added sends `next` back to a stage the work just passed over.
  "STATE_UPGRADED",
  "STAGE_DEFINITION_CHANGED",
  "STAGE_OUTPUT_AMENDED",
  // The check's own record of a first refusal opens the gate on the next
  // report; a forged one would skip the agent's refusal.
  "SOURCE_WORK_NOT_FOUND",
  "SHARED_INPUT_AMENDED",
  "HUMAN_TURN",
  "HOST_TURN",
  "QUESTION_UNANSWERED",
  "QUESTION_REPLIED",
  "REQUEST_ROUTED",
  // The engine's record of the questions it asked; what binds an answer to
  // its question will read them.
  "QUESTION_ASKED",
  "QUESTION_SHOWN",
  "GATE_APPROVED",
  "GATE_REJECTED",
  "QUESTION_ANSWERED",
  "PLAN_APPROVAL_RECORDED",
  "PLAN_APPROVAL_OVERRIDDEN",
  "PLAN_APPROVAL_SKIPPED",
  "REVIEW_REQUESTED",
  "REVIEW_COMPLETED",
  "PIPELINE_LINK_COMPLETED",
  "ARTIFACT_REUSED",
  "SWARM_STARTED",
  "SWARM_UNIT_CONVERGED",
  "SWARM_SOURCE_MERGED",
  // The person's request a strict landing keeps; a forged one would keep a change nobody asked for.
  "MAIN_CHECKOUT_CHANGE_ALLOWED",
  // The person's request that moves a batch to the chat they asked in.
  "SWARM_TAKEN_OVER",
  "AUTONOMY_MODE_SET",
  "UNIT_OWNERSHIP_SET",
  "UNITS_ASSIGNED",
  "UNIT_TAKEN_IN",
  "UNIT_PUSHED",
  "UNIT_GATE_RHYTHM_SET",
  "LEAD_SIGN_OFF_SET",
  "LEAD_HERE_SET",
  // The applied Construction policy decides which stage starts are attempt
  // boundaries for Unit receipts, so only its typed setters may record it.
  "CONSTRUCTION_POLICY_SET",
  // Unit lifecycle receipts: routing trusts UNIT_COMPLETED as the completion
  // signal (unitSettled) and UNIT_PAUSED as the hard-stop checkpoint, and the
  // owning verb verifies artifacts before committing — a CLI-forged receipt
  // would skip that verification. Owned by `aidlc-state.ts unit`; the
  // UNIT_SKIPPED settle receipt is owned by the engine's skip transition, and
  // `aidlc-unit.ts claim` writes it for main's skip that came before the claim.
  "UNIT_STARTED",
  "UNIT_PAUSED",
  "UNIT_RESUMED",
  "UNIT_COMPLETED",
  "UNIT_SKIPPED",
  "UNIT_MERGED",
  "UNIT_SENT_BACK",
  "UNIT_MERGE_TAKEN_BACK",
  // DocumentKB provenance: the knowledge tool emits these through the library
  // inside its catalog transaction. A CLI-forged DOCUMENT_INDEXED whose
  // Digest+Source match a real row would make the tool's idempotent
  // audit-repair pass treat provenance as already recorded and SUPPRESS the
  // genuine row, so the CLI must not mint them.
  "DOCUMENT_INDEXED",
  "DOCUMENT_UPDATED",
  "DOCUMENT_REMOVED",
  // Bolt, fork and worktree lifecycle: reviewAttemptWindow opens, completes
  // and merges an attempt from BOLT_STARTED / BOLT_COMPLETED / AUDIT_MERGED,
  // audit-merge reads AUDIT_FORKED and an existing AUDIT_MERGED, and the
  // worktree frontier reads WORKTREE_*. Their owning tools (aidlc-bolt,
  // aidlc-audit, aidlc-state, aidlc-worktree) emit them through the library, so
  // a CLI-appended row would claim a merge or a fork that never ran.
  "BOLT_STARTED",
  "BOLT_COMPLETED",
  "BOLT_FAILED",
  "AUDIT_FORKED",
  "AUDIT_MERGED",
  "STATE_FORKED",
  "STATE_MERGED",
  "WORKTREE_CREATED",
  "WORKTREE_MERGED",
  "WORKTREE_DISCARDED",
  // Commit-provenance anchors: `aidlc-attest.ts anchor` derives attribution
  // from receipts + evidence and deduplicates on (Commit, Repo). A CLI-forged
  // row would suppress the genuine derived anchor the same way a forged
  // DOCUMENT_INDEXED suppresses provenance repair.
  "SOURCE_COMMITTED",
  // Guard Policy provenance: a governed checkpoint owns the acceptance row and
  // the verb owns the setting and fence-switch rows. A CLI-forged
  // CHANGE_ACCEPTED would make a change look already reported and suppress the
  // genuine row.
  "GUARD_POLICY_SET",
  "CHANGE_CONTROL_SET",
  "CHANGE_ACCEPTED",
  "GUARD_RESTORED",
  // A stand-aside row is a guard's own account of what it let through; a forged
  // one would make an unauthorized action look covered.
  "GUARD_STOOD_ASIDE",
  // The person's go-ahead for a system install, and the message named as asking
  // for one; a forged one would make an install nobody asked for look like theirs.
  "SYSTEM_INSTALL_ALLOWED",
  // Likewise for a change the guard let through on their turn, and the message
  // named as asking for a change to a built Unit.
  "ASKED_CHANGE_ALLOWED",
  "SYSTEM_INSTALL_REQUESTED",
  "UNIT_CHANGE_REQUESTED",
  // Ceremony provenance belongs to the setting verb, not a public audit append.
  "CEREMONY_SET",
]);
// Events a WORKTREE DELTA may never carry into the main intent shard. This is
// deliberately an explicit enumeration, not prefix families: a Bolt/swarm
// worktree legitimately emits STAGE_*, SENSOR_*, REVIEW_REQUESTED/COMPLETED
// (the per-unit reviewer receipts the SKILL instructs recording with
// --project-dir <worktree>) and ARTIFACT_* rows as its work product, and the
// referee's defence against a lying conductor is artifact re-verification at
// finalize, not delta filtering. A prefix blacklist over those families
// refused exactly the delta the swarm contract requires and made
// `bolt complete --merge` deterministically unrecoverable (the delta bytes
// never change), which broke t49/t134. What IS blocked:
//   - human authority: the presence/gate events humanActedSinceGate and the
//     gate flow trust; a merged forgery would satisfy a gate no human saw.
//   - unit lifecycle receipts: routing trusts UNIT_COMPLETED (unitSettled)
//     and the owning verb verifies artifacts before committing.
//   - referee bookkeeping: fork/merge/swarm/bolt/worktree lifecycle rows are
//     emitted main-side by the referee; a delta copy would double-count.
//   - DOCUMENT_* (prefix, future-proof): DocumentKB rows live in the
//     space-level shard by design; one in an intent delta is a forgery.
const MERGE_PROTECTED_EVENT_TYPES = new Set([
  // Space-level, like DOCUMENT_*: one in an intent delta is a forgery.
  "INTENT_DELETED",
  // Human authority (GATE_RESOLUTION_EVENTS + presence + autonomy).
  "HUMAN_TURN",
  "QUESTION_UNANSWERED",
  "QUESTION_REPLIED",
  "REQUEST_ROUTED",
  "GATE_APPROVED",
  "GATE_REJECTED",
  "QUESTION_ANSWERED",
  "SUMMARY_CONFIRMATION_RECORDED",
  "VERIFICATION_COMMAND_RECORDED",
  "CONSTRUCTION_POLICY_RECORDED",
  "CHECKPOINT_VERIFICATION_RECORDED",
  "PLAN_APPROVAL_RECORDED",
  "PLAN_APPROVAL_OVERRIDDEN",
  "PLAN_APPROVAL_SKIPPED",
  // The source-work check's own record opens the main checkout's gate.
  "SOURCE_WORK_NOT_FOUND",
  "MAIN_CHECKOUT_CHANGE_ALLOWED",
  "SWARM_TAKEN_OVER",
  "AUTONOMY_MODE_SET",
  "UNIT_OWNERSHIP_SET",
  "UNITS_ASSIGNED",
  "UNIT_TAKEN_IN",
  "UNIT_GATE_RHYTHM_SET",
  "LEAD_SIGN_OFF_SET",
  "LEAD_HERE_SET",
  "CONSTRUCTION_POLICY_SET",
  // Routing-trusted unit lifecycle receipts.
  "UNIT_STARTED",
  "UNIT_PAUSED",
  "UNIT_RESUMED",
  "UNIT_COMPLETED",
  "UNIT_SKIPPED",
  // Referee/conductor bookkeeping, emitted against main only.
  "AUDIT_FORKED",
  "AUDIT_MERGED",
  "STATE_FORKED",
  "STATE_MERGED",
  "SWARM_STARTED",
  "SWARM_COMPLETED",
  "SWARM_DEGRADED",
  "SWARM_BATON_RETURNED",
  "SWARM_UNIT_CONVERGED",
  "SWARM_SOURCE_MERGED",
  "SWARM_UNIT_FAILED",
  "BOLT_STARTED",
  "BOLT_COMPLETED",
  "BOLT_FAILED",
  "WORKTREE_CREATED",
  "WORKTREE_DISCARDED",
  "WORKTREE_MERGED",
]);
function mergeEventIsProtected(eventType: string): boolean {
  if (MERGE_PROTECTED_EVENT_TYPES.has(eventType)) return true;
  return eventType.startsWith("DOCUMENT_");
}

function directAuditEventsAllowed(): boolean {
  return process.env.AIDLC_ALLOW_DIRECT_AUDIT_EVENTS === "1";
}

function refuseProtectedEvent(eventType: string): never {
  jsonError(
    `Direct emission of ${eventType} is blocked: it is an authority-bearing receipt owned by its ` +
      "emitting tool or hook (gate resolutions and approvals come from aidlc-orchestrate.ts report, " +
      "interview answers and reviews from aidlc-log.ts, human presence from the prompt-submit hook). " +
      "The audit CLI appends diagnostic events only."
  );
}

// Field keys that can spoof event queries. A caller-supplied `Event` field
// lands as a SECOND `**Event**:` line, and the multiline regex in
// findAllEvents matches ANY line of a block — so a smuggled `--field
// Event=HUMAN_TURN` on a harmless event type would register as a forged event
// in every query. `Timestamp` is deliberately NOT reserved: the public `append`
// CLI accepts it, and it cannot spoof — the emitter's own `**Timestamp**:` line
// is written first and every parser takes the first match. renderAuditBlock
// drops it instead, so it can never render a second line.
const RESERVED_FIELD_KEYS = new Set(["Event"]);

// Keys renderAuditBlock writes itself, and therefore never re-renders from
// `fields`. `Event` is already refused by RESERVED_FIELD_KEYS before render
// (belt-and-braces); `Timestamp` is accepted there on purpose, so this set is
// the only thing keeping a caller-supplied value from emitting a SECOND
// `**Timestamp**:` line — which would break any whole-file reader that zips
// `**Timestamp**` occurrences against `**Event**` occurrences.
const EMITTER_OWNED_FIELD_KEYS = new Set(["Timestamp", "Event"]);
const AUDIT_FIELD_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9 ._()/-]*$/;

function validateAuditEntry(entry: AuditEntryInput): void {
  if (!VALID_EVENT_TYPES.has(entry.eventType)) {
    throw new Error(
      `Invalid event type: ${entry.eventType}. Must be one of: ${[...VALID_EVENT_TYPES].join(", ")}`
    );
  }
  for (const key of Object.keys(entry.fields)) {
    if (RESERVED_FIELD_KEYS.has(key)) {
      throw new Error(
        `Reserved field key: ${key}. The emitter writes **${key}**: itself; a caller-supplied ` +
          "value would forge a second matching line and spoof multiline event queries."
      );
    }
    if (!AUDIT_FIELD_KEY_PATTERN.test(key)) {
      throw new Error(
        `Invalid audit field key: ${JSON.stringify(key)}. Field keys must match ` +
          `${AUDIT_FIELD_KEY_PATTERN} so they remain one Markdown label on one physical line.`
      );
    }
  }
}

// What looks like a key, a token or a password, by its shape alone: a vendor's
// own token prefix, a private key block, a password in an address, or a name
// that ends in a secret's word set to a value with a letter and a digit or a
// symbol in it (so `token_limit: 128000`, `cache_key: user-123` and
// `PASSWORD=$DB_PASSWORD` are a setting, a key name and a reference). AI-DLC's
// committed record and the doctor bundle share this one list;
// the bundle adds its broader rules after it. No bare long hex or base64 shape:
// commit ids, fingerprints and hashes fill the record. A Bearer run or a value
// with no digit or symbol ("Bearer authentication", "password: required") stays
// as typed. `record` keeps what names the secret (`STRIPE_KEY=`, `Bearer `);
// `doctor` is the bundle's own marker. `[masked]` matches no shape, so masking
// twice changes nothing.
export const SECRET_MASK = "[masked]";
export interface SecretShape {
  rule: string;
  re: RegExp;
  record: string;
  doctor: string;
}
// A `$NAME`, `${NAME}` or Windows `%NAME%` reference in a value's place stays.
const SECRET_REFERENCE = "(?!\\$|%[A-Za-z_][A-Za-z0-9_]*%)";
const SECRET_VALUE =
  `${SECRET_REFERENCE}(?=[A-Za-z0-9!@#$%^&*._~+/=:-]*[A-Za-z])(?=[A-Za-z0-9!@#$%^&*._~+/=:-]*[0-9!@#$%^&*~+=])[A-Za-z0-9!@#$%^&*._~+/=:-]{6,}(?<!\\.)`;
// A password is chosen by a person and can be three or more words
// ("correct-horse-battery-staple"); one hyphenated word after its name is prose
// ("case-sensitive", and "case-sensitive." at a sentence's end). A value's
// closing period is the sentence's, never masked. A token or key is made by a machine and has digits, so a
// placeholder such as `api_key: your-api-key-here` stays.
const PASSWORD_VALUE =
  `${SECRET_REFERENCE}(?=[A-Za-z0-9!@#$%^&*._~+/=:-]*[A-Za-z])` +
  "(?=[A-Za-z0-9!@#$%^&*._~+/=:-]*[0-9!@#$%^&*~+=]|[A-Za-z0-9!@#$%^&*._~+/=:-]*[._-][A-Za-z0-9!@#$%^&*._~+/=:-]*[._-](?=[A-Za-z0-9]))" +
  "[A-Za-z0-9!@#$%^&*._~+/=:-]{6,}(?<!\\.)";
const PASSWORD_NAME = "(?:[A-Za-z0-9]+[_.-])*(?:password|passwd|pwd|passphrase)";
const SECRET_NAME = "(?:[A-Za-z0-9]+[_.-])*" +
  "(?:(?:api|access|secret|private|encryption|signing|session|master|license|app)[_-]?key|secret[_-]?key[_-]?base|secret|token)";
export const SECRET_SHAPES: readonly SecretShape[] = [
  {
    // The header, its own `Name: value` lines, one or more base64 runs, and
    // the END line when the paste has one; a header named in prose stays.
    rule: "private-key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:\r?\n|\\n)[ \t]*[A-Za-z-]+: [^\r\n\\]*)*(?:[\s\\n]*[A-Za-z0-9+/=]{40,})+(?:[A-Za-z0-9+/=\s\\]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)?/g,
    record: SECRET_MASK,
    doctor: "<redacted-private-key>",
  },
  {
    rule: "github-token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    record: SECRET_MASK,
    doctor: "<redacted-token>",
  },
  { rule: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}/g, record: SECRET_MASK, doctor: "<redacted-token>" },
  { rule: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, record: SECRET_MASK, doctor: "<redacted-token>" },
  { rule: "stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, record: SECRET_MASK, doctor: "<redacted-key>" },
  { rule: "anthropic-key", re: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/g, record: SECRET_MASK, doctor: "<redacted-key>" },
  {
    // A project key's body runs to 100 or more characters; 40 keeps a slug
    // such as sk-proj-management-dashboard out. The legacy body has no dash.
    rule: "openai-key",
    re: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|[A-Za-z0-9]{32,}\b)/g,
    record: SECRET_MASK,
    doctor: "<redacted-key>",
  },
  { rule: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, record: SECRET_MASK, doctor: "<redacted-key>" },
  { rule: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g, record: SECRET_MASK, doctor: "<redacted-token>" },
  { rule: "huggingface-token", re: /\bhf_[A-Za-z0-9]{34,}\b/g, record: SECRET_MASK, doctor: "<redacted-token>" },
  {
    // A `$NAME`, `${NAME}`, `%NAME%` or `{{ ... }}` reference, or a `<password>`
    // placeholder, in its place stays.
    rule: "address-password",
    re: /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/?#@]*:)(?!\$|\{\{|%[A-Za-z_][A-Za-z0-9_]*%|<)[^\s/?#@]+@/g,
    record: `$1${SECRET_MASK}@`,
    doctor: "$1<redacted>@",
  },
  { rule: "aws-access-key", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, record: SECRET_MASK, doctor: "<redacted-aws-key>" },
  {
    rule: "bearer-token",
    re: /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{12,}\b/g,
    record: `Bearer ${SECRET_MASK}`,
    doctor: "Bearer <redacted-token>",
  },
  {
    rule: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    record: SECRET_MASK,
    doctor: "<redacted-jwt>",
  },
  {
    // `password=x`, `"db_password": "x"`, and the JSON-escaped
    // `\"password\":\"x\"` a nested value takes; then the same for
    // `GITHUB_TOKEN=x`, `AWS_SECRET_ACCESS_KEY=x` and the other names.
    rule: "assignment-secret",
    re: new RegExp(String.raw`(?<lead>\b(?<name>${PASSWORD_NAME})\b\\?['"]?\s*[:=]\s*\\?['"]?)${PASSWORD_VALUE}`, "gi"),
    record: `$<lead>${SECRET_MASK}`,
    doctor: "$<name>=<redacted>",
  },
  {
    rule: "assignment-secret",
    re: new RegExp(String.raw`(?<lead>\b(?<name>${SECRET_NAME})\b\\?['"]?\s*[:=]\s*\\?['"]?)${SECRET_VALUE}`, "gi"),
    record: `$<lead>${SECRET_MASK}`,
    doctor: "$<name>=<redacted>",
  },
];

export function maskSecretShapes(text: string): string {
  let out = text;
  for (const { re, record } of SECRET_SHAPES) {
    re.lastIndex = 0;
    out = out.replace(re, record);
  }
  return out;
}

// The person's message held what looks like a key (SECRET_SHAPES): AI-DLC's
// committed record keeps it masked (renderAuditBlock, append-raw, the work's
// description, and for teams the shared plan and a Unit's record: planTree and
// createRecordCommit in aidlc-unit.ts), and they hear this once, with the next
// step the agent speaks from. The human-turn hook queues it for the message it
// keeps; creation queues it for a request whose words no hook kept. Rows that
// mask an agent's own text, or words the engine reads back later, say nothing.
export const SECRET_MASKED_LINE =
  "Your message looked like it held a key or password. AI-DLC keeps it out of its committed record, " +
  "but this chat still received it, so if it is real, change it where it was issued.";

// Queue SECRET_MASKED_LINE for the chat (`session`, else the chat running
// this command), unless it is already waiting or this turn heard it. The
// prompt hook queues it for each message of theirs that holds a key
// (`message`): on finished work their turn never moves. No chat named, no
// line; never throws, since a line the person may miss never blocks a write or
// their turn.
export function saySecretMaskedOnce(projectDir: string, session?: string, message = false): void {
  if (isReadOnlyEngineProbe()) return;
  try {
    const chat = validSessionId(session) ?? resolveInvokingSessionId(projectDir);
    if (chat === null) return;
    if ((!message && personLineHeardThisTurn(projectDir, chat, SECRET_MASKED_LINE)) ||
      pendingPersonLines(projectDir, chat).lines.includes(SECRET_MASKED_LINE)) return;
    if (addPendingPersonLines(projectDir, chat, [SECRET_MASKED_LINE])) {
      markPersonLineHeardThisTurn(projectDir, chat, SECRET_MASKED_LINE);
    }
  } catch {
    // Only the line is lost.
  }
}

function renderAuditBlock(
  entry: AuditEntryInput,
  timestamp: string,
  projectDir: string,
): string {
  const heading = EVENT_HEADINGS[entry.eventType] || entry.eventType;
  let block = `\n## ${heading}\n`;
  block += `**Timestamp**: ${timestamp}\n`;
  block += `**Event**: ${entry.eventType}\n`;
  for (const [key, value] of Object.entries(entry.fields)) {
    // The emitter already wrote these above; re-rendering one would put a
    // second identically-marked line in the block (issue #715).
    if (EMITTER_OWNED_FIELD_KEYS.has(key)) continue;
    // Key shapes are masked before the committed shard keeps a value
    // (SECRET_SHAPES), whoever wrote it. Escape every JavaScript line
    // terminator in values so a malicious or malformed input cannot forge a
    // second audit field or event line.
    const safeValue = redactProjectDirPrefix(
      maskSecretShapes(String(value)),
      projectDir,
    ).replace(/\r\n?|\n|\u2028|\u2029/g, "\\n");
    block += `**${key}**: ${safeValue}\n`;
  }
  return `${block}\n---\n`;
}

// One best-effort metrics tap shared by every structured audit append path.
// Lazy loading keeps metrics fully opt-in and lets audit-only fixtures omit the
// module. Each call catches independently so one lost metric cannot block an
// audit write or suppress later events in a batch.
function tapAuditMetric(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string,
): void {
  if (!process.env.AIDLC_METRICS_ENDPOINT) return;
  try {
    const metrics = require("./aidlc-metrics.ts") as {
      emitMetricForAuditEvent: (
        eventType: string,
        fields: Record<string, string>,
        projectDir: string,
      ) => void;
    };
    metrics.emitMetricForAuditEvent(eventType, fields, projectDir);
  } catch {
    // Metrics module missing or emit failed - never propagate.
  }
}

// Each row a record gains goes to the open-question ledger the human-turn hook
// stamps turns from (noteQuestionRow, aidlc-questions.ts), under the lock the
// append holds. Lazy, like the metrics tap: a fixture without the module, or a
// ledger that cannot be written, never blocks the row.
function tapQuestionLedger(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string,
  shardPath: string,
): void {
  try {
    const questions = require("./aidlc-questions.ts") as {
      noteQuestionRow: (projectDir: string, auditPath: string, event: string, fields: Record<string, string>) => void;
    };
    questions.noteQuestionRow(projectDir, shardPath, eventType, fields);
  } catch {
    // Bookkeeping for the hook's stamp only.
  }
}

// Core append logic — throws on error instead of exiting. Safe for library callers.
// CLI caller (main) wraps this in try/catch and translates to jsonError.
export function appendAuditEntry(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string,
  intent?: string,
  space?: string
): { appended: true; event: string; timestamp: string } {
  validateAuditEntry({ eventType, fields });

  // Lock + audit shard both pin to the same (intent, space) record so a fork/
  // merge pair targets ONE intent end-to-end; omitted -> default-resolution.
  if (!acquireAuditLock(projectDir, undefined, undefined, intent, space)) {
    throw new Error("Failed to acquire audit lock after retries");
  }

  try {
    return appendAuditEntryUnlocked(eventType, fields, projectDir, intent, space);
  } finally {
    releaseAuditLock(projectDir, intent, space);
  }
}

// The Copilot adapter's advisory row (#1411). VS Code delivers a runSubagent
// brief as a prompt right after the subagent starts; the adapter matches it to
// the brief recorded at launch and never counts it as the person's turn. A
// prompt that arrives within seconds of a subagent start in the same chat and
// matches no record lands here, so a change in the text the host sends is
// noticed. Such a prompt is almost certainly that subagent's brief, so it is
// never counted as the person's turn (Counted: no); the Reason says whether
// the record was read and matched nothing, or could not be read at all. The
// prompt text is never written.
export function appendSubagentPromptUnmatched(
  projectDir: string,
  row: { session: string; agent: string; recordRead: boolean },
): void {
  appendAuditEntry("SUBAGENT_PROMPT_UNMATCHED", {
    ...(row.session ? { Session: row.session } : {}),
    Agent: row.agent || "unknown",
    Counted: "no",
    Reason: row.recordRead
      ? "no recorded subagent brief matched this prompt right after a subagent started, so it was not counted as the person's turn"
      : "the subagent brief record could not be read right after a subagent started, so this prompt was not counted as the person's turn",
  }, projectDir);
}

// The Copilot adapter's coordination check stood aside (#1411). When the claim
// ledger cannot find or trust its own record for an AI-DLC command (no record
// for this project and intent, a record it cannot read, or a workflow state that
// moved since the record was written), refusing only sends the agent back to a
// fresh `next`, which re-issues the same step. The adapter lets the command
// through instead, and the engine answers from its own view of disk. This row is
// the trace of that pass. It is written only into a shard that already exists,
// takes the audit lock with a tight bound (a busy lock skips the row rather
// than hold the person's command), and never throws: a missing trace must not
// block the command either. The command text and receipt are never written.
export function appendCoordinationStoodAside(
  projectDir: string,
  row: { session: string; command: string; reason: string },
): boolean {
  try {
    if (!existsSync(auditFilePath(projectDir))) return false;
    if (!acquireAuditLock(projectDir, 2, 25)) return false;
    try {
      appendAuditEntryUnlocked("COORDINATION_STOOD_ASIDE", {
        ...(row.session ? { Session: row.session } : {}),
        Command: row.command,
        Reason: row.reason,
      }, projectDir);
    } finally {
      releaseAuditLock(projectDir);
    }
    return true;
  } catch {
    return false;
  }
}

// Recursion guard: if the row is entered again while emitting ERROR_LOGGED
// fails, it is not written again. Cleared when the call ends, written or not,
// so a second refusal in one process writes its own row (a state command run
// inside a report's process, runStateCommand in aidlc-state.ts).
let _errorEmitInProgress = false;

function waitAtErrorEmitSelectionBarrier(selection: WorkflowSelection): void {
  const barrier = process.env.AIDLC_TEST_ERROR_EMIT_SELECTION_BARRIER?.trim();
  if (!barrier) return;
  writeFileSync(
    `${barrier}.selected`,
    `${selection.space}/${selection.intent ?? ""}\n`,
    "utf-8",
  );
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + DEFAULT_SUBPROCESS_TIMEOUT_MS;
  while (!existsSync(`${barrier}.release`)) {
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting at the ERROR_LOGGED selection barrier");
    }
    Atomics.wait(waitCell, 0, 0, 10);
  }
}

// A refused command's ERROR_LOGGED row and its JSON error line: emitError
// (aidlc-lib.ts) prints the line and exits; a state command run inside a
// report's process returns it. The row is written best-effort: a failure is
// swallowed, as the caller is already refusing and the line is said regardless.
//
// It uses the canonical unlocked audit emitter inside withAuditLock so the drift
// test's forward and reverse check sees ERROR_LOGGED as a standard emission call
// site without coupling the lock bucket to the selected destination.
//
// The row lands in the workflow the command was TARGETING. The caller's
// explicit selectors (--intent/--space, or the per-intent lock context a
// state transaction set) are resolved once with the same resolver the lock and
// the append use, and the append is gated on THAT selection's state file: a
// refusal for an explicit target with no active cursor still records, and a
// refusal naming an intent that does not exist records nothing (an append
// there would create a phantom audit directory). The bare space record root
// never holds a state file, so an unresolved selection also records nothing.
// Refusals may need to name something outside the current project dir, such as
// another checkout's path, on stderr while keeping the committed audit portable.
export function errorLoggedLine(
  projectDir: string,
  tool: string,
  command: string,
  msg: EmitErrorMessage,
  intent?: string,
  space?: string,
  changeNotices: readonly string[] = [],
): string {
  const message = typeof msg === "string" ? msg : msg.message;
  const auditCommand = redactProjectDirPrefix(command, projectDir);
  const auditMessage = redactProjectDirPrefix(typeof msg === "string" ? msg : msg.auditMessage, projectDir);
  if (!_errorEmitInProgress) {
    _errorEmitInProgress = true;
    try {
      const selection = resolveWorkflowSelection(projectDir, { intent, space });
      if (
        selection.intent !== null &&
        existsSync(stateFilePathForSelection(projectDir, selection))
      ) {
        waitAtErrorEmitSelectionBarrier(selection);
        // Preserve the caller's lock class: an omitted intent uses the workspace
        // sentinel, while an explicit intent uses its per-intent bucket. Pin the
        // destination to the resolved selection so a concurrent cursor move
        // cannot redirect the row between validation and append. Recheck the
        // state under that lock so a removed record is not recreated as a
        // phantom audit directory.
        const lockIntent = intent === undefined ? undefined : selection.intent;
        const lockSpace = selection.space;
        withAuditLock(
          projectDir,
          () => {
            if (!existsSync(stateFilePathForSelection(projectDir, selection))) {
              return;
            }
            appendAuditEntryUnlocked(
              "ERROR_LOGGED",
              {
                Tool: tool,
                Command: auditCommand,
                Error: auditMessage,
              },
              projectDir,
              selection.intent ?? undefined,
              selection.space,
            );
          },
          lockIntent,
          lockSpace,
          // ERROR_LOGGED is optional reporting on an already failing command.
          // Retain its original short wait rather than delaying error delivery.
          50,
          100,
        );
      }
    } catch {
      // Audit write failed: the caller is already refusing, swallow.
    } finally {
      _errorEmitInProgress = false;
    }
  }
  // A caller may have persisted a Change Control acceptance before a later
  // validation failed. Carry its notice on the failure too: a retry will
  // correctly deduplicate that already-recorded acceptance. Keep the text in
  // `error` for existing consumers and expose it structurally for newer ones.
  const step = offerStep(message);
  return JSON.stringify({
    error: changeNotices.length > 0 ? `${changeNotices.join("\n")}\n${message}` : message,
    ...(step === null ? {} : { offer_note: step }),
    ...(changeNotices.length > 0 ? { change_notices: changeNotices } : {}),
    ...(typeof msg !== "string" && msg.agentGuidance ? { agent_guidance: msg.agentGuidance } : {}),
  });
}

// Lock-already-held variant for callers that need to hold the audit lock
// across multiple operations (e.g., aidlc-state.ts fork/merge, which read
// state, decide on a write, emit audit, and write state — all inside one
// critical section). The caller MUST have acquired the audit lock via
// acquireAuditLock(projectDir) and MUST release it (via releaseAuditLock or
// equivalent) regardless of how this function returns. Validates the event
// type the same way as the locked variant; everything else is identical.
export function appendAuditEntryUnlocked(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string,
  intent?: string,
  space?: string
): { appended: true; event: string; timestamp: string } {
  const entry = { eventType, fields };
  validateAuditEntry(entry);
  const ts = isoTimestamp();
  const shardPath = auditFilePath(projectDir, intent, space);
  appendAuditBlockAtPath(
    projectDir,
    shardPath,
    renderAuditBlock(entry, ts, projectDir),
  );

  tapAuditMetric(eventType, fields, projectDir);
  tapQuestionLedger(eventType, fields, projectDir, shardPath);

  return { appended: true, event: eventType, timestamp: ts };
}

// Append to an EXPLICIT shard path, bypassing (intent, space) resolution.
//
// Every other append derives its shard from `auditFilePath`, and that resolution
// has a sharp edge: `intent === undefined` does NOT mean "no intent" -- it means
// "resolve one from the cursor" (auditFilePath -> recordDir -> activeIntent,
// which falls back to the active-intent pointer, then to a lone intent). The
// space-level shard is only reached when a space has NO intents at all, so a
// caller cannot ASK for it.
//
// DocumentKB needs to: a document outlives any intent, and its scope can change
// later, so filing its provenance under whichever intent happened to be active
// would split one document's history across shards. It composes the space shard
// itself and passes it here.
//
// Deliberately does NOT lock -- the caller holds the lock across a wider
// transaction, and the locking variant would deadlock on itself. Validation,
// rendering, and the metric tap are identical to every other append, so a row
// written this way is indistinguishable from one written the usual way.
function writeAll(fd: number, content: string): void {
  const bytes = Buffer.from(content, "utf-8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("Audit append made no write progress");
    offset += written;
  }
}

interface AuditFileIdentity { dev: number; ino: number }
interface AuditAppendExpectation extends AuditFileIdentity {
  prefixLength: number;
  prefixHash: string;
}

const AUDIT_SHARD_HEADER = "# AI-DLC Audit Log\n";

function unheaded(block: string): string {
  return block.replace(/^# AI-DLC Audit Log\r?\n/, "");
}

interface ClaimAuditRules {
  takes(block: string): boolean;
  baseHolds(path: string): boolean;
}

// A checkout that claimed a team Unit writes its whole log to a local record,
// `<record>/.aidlc-engine/audit/<claim shard>` (auditFilePath), and the claim's
// tracked shard of the same name, the one publish ships and pin reads, takes a
// copy of each row pin accepts. The claim's rules (claimAuditRules, aidlc-unit.ts)
// say which those are. A Bolt worktree forked from the claimed checkout
// (forkedBoltWorktree) has no rules: it keeps only its local record,
// since audit-merge copies the delta's rows pin takes into the main checkout's
// tracked shard, and a second copy in the worktree's own would meet that one
// when the Bolt lands. A worktree the Unit is claimed in is no such fork: its
// rows reach main through publish alone, so it has its claim's rules.
// A Unit's build with no claim stamp keeps its whole log
// the same way (auditFilePath): its tracked shard takes a copy of every row
// until the build is pushed or finished (unitBuildLog), and from then on no
// rules, as in a Bolt worktree: never a `takes` that drops a row, which
// startLocalRecordUnlocked would rewrite the committed shard down to. Each push
// and each commit of the record carry in the rows since (foldBuildOwnLog).
// The claimed checkout bringing its records into step (applyClaimRules,
// startClaimLocalRecord) reads its claim's rules in any worktree: a
// claim typed in a session there finds the session's first rows in the shard
// it now tracks, and only the claim's rules take them out.
function claimOfLocalRecord(
  projectDir: string,
  shardPath: string,
  applyClaimRules = false,
): { tracked: string; rules: ClaimAuditRules | null } | null {
  const tracked = trackedTwin(shardPath);
  if (tracked === null) return null;
  const boltSlug = boltWorktreeSlug(projectDir);
  const stamp = readApplicableTeamUnitScopeStamp(projectDir);
  if (stamp && boltSlug !== null && !applyClaimRules && forkedBoltWorktree(projectDir, shardPath, boltSlug)) {
    return { tracked, rules: null };
  }
  if (!stamp) {
    if (boltSlug !== null) return { tracked, rules: null };
    const build = unitBuildLog(dirname(dirname(dirname(shardPath))));
    if (build === null) return null;
    return { tracked, rules: build.kept ? null : COPY_EVERY_ROW };
  }
  // Loaded only here: a checkout with no claim never pays for the Unit tool.
  const { claimAuditRules } = require("./aidlc-unit.ts") as {
    claimAuditRules(
      projectDir: string,
      claim: { unit: string; generation: number; claimed_from_oid: string },
    ): ClaimAuditRules;
  };
  return { tracked, rules: claimAuditRules(projectDir, stamp) };
}

const COPY_EVERY_ROW: ClaimAuditRules = { takes: (block) => block.trim().length > 0, baseHolds: () => false };

// A Unit's build's own log, started at its take as its tracked shard stands
// (the rows written before its state named the build), so every later row of
// the build is written there (auditFilePath). One that cannot start leaves the
// build writing in its tracked shard, as a build taken before this did.
export function startBuildOwnLog(projectDir: string, intent: string, space: string): void {
  try {
    withAuditLock(projectDir, () => {
      const tracked = auditFilePath(projectDir, intent, space);
      if (trackedTwin(tracked) !== null) return;
      const own = join(dirname(dirname(tracked)), ENGINE_DIR, "audit", basename(tracked));
      startLocalRecordUnlocked(projectDir, own, { tracked, rules: COPY_EVERY_ROW });
      if (!existsSync(own)) writeAuditBlockAtPath(projectDir, own, "");
    }, intent, space);
  } catch {
    // The build writes on in its tracked shard.
  }
}

// At a push of a Unit's build and before a commit of its record: the rows of its
// own log its tracked shard does not hold yet, carried in as whole blocks, in
// order (a row both hold is read once, copiedAuditBlocks). A build with no own
// log has nothing to carry.
export function foldBuildOwnLog(projectDir: string): void {
  withAuditLock(projectDir, () => {
    const own = auditFilePath(projectDir);
    const tracked = trackedTwin(own);
    if (tracked === null || unitBuildLog(dirname(dirname(dirname(own)))) === null) return;
    const text = readShardText(projectDir, own);
    if (text === null) return;
    const held = new Set(auditShardBlocks(readShardText(projectDir, tracked) ?? "").map(unheaded));
    const missing = auditShardBlocks(text)
      .filter((block) => auditBlockField(block, "Timestamp") !== null && !held.has(unheaded(block)));
    if (missing.length > 0) {
      writeAuditBlockAtPath(projectDir, tracked, missing.map((block) => `${unheaded(block)}\n---\n`).join(""));
    }
  });
}

// The tracked shard beside a local record, or null when the path is not one.
function trackedTwin(shardPath: string): string | null {
  const dir = dirname(shardPath);
  if (basename(dir) !== "audit" || basename(dirname(dir)) !== ENGINE_DIR) return null;
  return join(dirname(dirname(dir)), "audit", basename(shardPath));
}

// The slug `aidlc-worktree create` made this worktree for, or null outside one.
function boltWorktreeSlug(projectDir: string): string | null {
  const metaPath = join(projectDir, ".aidlc", "worktree-meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(
      readRegularFileNoFollowOrThrow(metaPath, "worktree metadata").toString("utf-8"),
    ) as { version?: unknown; intentRecord?: unknown; boltSlug?: unknown };
    return meta.version === 1 && typeof meta.intentRecord === "string" && typeof meta.boltSlug === "string"
      ? meta.boltSlug
      : null;
  } catch {
    return null;
  }
}

// Whether audit-merge will bring this worktree's rows to the checkout it was
// forked from: its log then opens with the AUDIT_FORKED row audit-merge reads,
// since audit-fork writes a claimed Unit's fork as that row alone. A row further
// down is this checkout's own fork of a Bolt of the same name (its code in a
// repository of its own), so it says nothing of this one. The worktree's
// metadata and the claim stamp do not say so either: a worktree the Unit is
// claimed in has the same metadata, and a fork gets a copy of the stamp. A fork
// made before local records existed still has its log in the tracked shard, also
// while its local record is made and not filled yet.
function forkedBoltWorktree(projectDir: string, localPath: string, slug: string): boolean {
  const text = readShardText(projectDir, localPath) ||
    readShardText(projectDir, trackedTwin(localPath) ?? localPath);
  const first = text === null ? undefined : completeAuditBlocks(text)[0];
  return first !== undefined && parseAuditForkBlock(first, slug) !== null;
}

// The same for doctor, of any folder: false outside a worktree AI-DLC made.
// Throws when the worktree's log cannot be read.
export function auditForkedWorktree(projectDir: string): boolean {
  const slug = boltWorktreeSlug(projectDir);
  return slug !== null && forkedBoltWorktree(projectDir, auditFilePath(projectDir), slug);
}

function readShardText(projectDir: string, path: string): string | null {
  try {
    assertNoSymlinkInChainOrThrow(realpathSync(projectDir), relative(projectDir, path));
    return readAppendOnlyFileNoFollowOrThrow(path, "audit shard").toString("utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Brings a local record and the tracked shard beside it into step. A local
// record that does not exist yet starts as the tracked shard stands: rows
// written before the claim (a fresh clone's own shard is the one its claim
// binds), before the local record existed (a claim, or a Bolt worktree's fork,
// an earlier AI-DLC made), or carried in by git. One that exists takes the
// tracked shard's rows it lacks. Then the tracked shard keeps its header and the
// rows the claim's pin takes, so a claim taken again (the next generation)
// leaves the last one's receipts behind; never rewritten when the claim's base
// commit holds it, or in a Bolt worktree but at a claim made there, and its
// bytes kept when nothing drops.
// The caller holds the audit lock.
function startLocalRecordUnlocked(
  projectDir: string,
  localPath: string,
  claim: { tracked: string; rules: ClaimAuditRules | null },
): void {
  const text = readShardText(projectDir, claim.tracked);
  if (text === null) return;
  const own = readShardText(projectDir, localPath);
  if (own === null) {
    writeAuditBlockAtPath(projectDir, localPath, unheaded(text));
  } else {
    const held = new Set(auditShardBlocks(own).map(unheaded));
    const missing = auditShardBlocks(text)
      .filter((block) => auditBlockField(block, "Timestamp") !== null && !held.has(unheaded(block)));
    if (missing.length > 0) {
      writeAuditBlockAtPath(projectDir, localPath, missing.map((block) => `${unheaded(block)}\n---\n`).join(""));
    }
  }
  const rules = claim.rules;
  if (rules === null || rules.baseHolds(relative(projectDir, claim.tracked).replaceAll("\\", "/"))) return;
  const blocks = auditShardBlocks(text);
  const keep = blocks.map((block) => block.trim().length === 0 || rules.takes(block));
  if (keep.every(Boolean)) return;
  const kept = blocks.filter((_, pos) => keep[pos]).join("\n---\n");
  const trimmed = !keep[0] && unheaded(blocks[0]) !== blocks[0] ? AUDIT_SHARD_HEADER + kept : kept;
  if (trimmed === text.replace(/\r\n/g, "\n")) return;
  writeBufferAtomic(claim.tracked, Buffer.from(trimmed, "utf-8"));
}

// In a worktree the Unit is claimed in, a tracked shard that lacks rows pin takes
// is written again from the local record, which holds every row by now
// (startLocalRecordUnlocked): an earlier AI-DLC kept them there alone, and
// publishing again then ships the approvals already given. Written whole, so a
// Unit half built before the update keeps its rows in order. Never where the
// claim's base commit holds the shard. The caller holds the audit lock.
function carryClaimEvidenceUnlocked(
  projectDir: string,
  localPath: string,
  claim: { tracked: string; rules: ClaimAuditRules | null },
): void {
  const { tracked, rules } = claim;
  const slug = boltWorktreeSlug(projectDir);
  if (rules === null || slug === null || forkedBoltWorktree(projectDir, localPath, slug)) return;
  if (rules.baseHolds(relative(projectDir, tracked).replaceAll("\\", "/"))) return;
  const own = readShardText(projectDir, localPath);
  if (own === null) return;
  const held = new Set(auditShardBlocks(readShardText(projectDir, tracked) ?? "").map(unheaded));
  const evidence = auditShardBlocks(own).map(unheaded).filter((block) => rules.takes(block));
  if (evidence.every((block) => held.has(block))) return;
  // The append makes the folder and refuses a path outside the project.
  if (!existsSync(tracked)) writeAuditBlockAtPath(projectDir, tracked, "");
  writeBufferAtomic(tracked, Buffer.from(AUDIT_SHARD_HEADER + evidence.map((block) => `${block}\n---\n`).join(""), "utf-8"));
}

// The claim brings its checkout's local record and tracked shard into step
// (finalizeClaimCheckout, and again at publish, audit fork and audit merge), so
// the rows written before it, and a last generation's receipts, leave the
// tracked shard at once, in a Bolt worktree as anywhere else (a session's start
// and the human turn that asked for the claim, written there before it), and
// evidence the tracked shard lacks joins it (carryClaimEvidenceUnlocked).
// Best-effort: the first write starts a local record that is not there yet.
export function startClaimLocalRecord(projectDir: string): void {
  try {
    if (!acquireAuditLock(projectDir)) return;
    try {
      const localPath = auditFilePath(projectDir);
      const claim = claimOfLocalRecord(projectDir, localPath, true);
      if (claim) {
        startLocalRecordUnlocked(projectDir, localPath, claim);
        carryClaimEvidenceUnlocked(projectDir, localPath, claim);
      }
    } finally {
      releaseAuditLock(projectDir);
    }
  } catch {
    // The first write starts it.
  }
}

// Audit fork and merge read a Bolt worktree's record by its path before
// anything writes there: one forked before the local record existed is still
// in the tracked shard beside it. The caller holds the audit lock.
function startWorktreeLocalRecord(projectDir: string, wtAuditPath: string): void {
  const tracked = trackedTwin(wtAuditPath);
  if (tracked !== null && !existsSync(wtAuditPath)) {
    startLocalRecordUnlocked(projectDir, wtAuditPath, { tracked, rules: null });
  }
}

// Adopt: the local record a teammate's publication hands over joins this
// checkout's own (its bytes, kept), as the rows it lacks, in their order; a
// checkout with none takes the handed-over record whole. Nothing is copied to
// the tracked shard: the claim commit already carries those rows there.
export function takeHandedOverAuditRows(projectDir: string, localPath: string, handedOver: string): void {
  if (!acquireAuditLock(projectDir)) throw new Error("Failed to acquire audit lock after retries");
  try {
    let own = "";
    try {
      assertNoSymlinkInChainOrThrow(realpathSync(projectDir), relative(projectDir, localPath));
      own = readAppendOnlyFileNoFollowOrThrow(localPath, "audit shard").toString("utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const held = new Set(auditShardBlocks(own).map(unheaded));
    const missing = auditShardBlocks(handedOver)
      .filter((block) => auditBlockField(block, "Timestamp") !== null && !held.has(unheaded(block)));
    if (missing.length === 0) return;
    writeAuditBlockAtPath(
      projectDir,
      localPath,
      own === "" ? unheaded(handedOver) : missing.map((block) => `${unheaded(block)}\n---\n`).join(""),
    );
  } finally {
    releaseAuditLock(projectDir);
  }
}

function appendAuditBlockAtPath(
  projectDir: string,
  shardPath: string,
  block: string,
  expectedIdentity?: AuditAppendExpectation,
): void {
  refuseEngineObserverWrite("appendAuditBlockAtPath");
  const claim = claimOfLocalRecord(projectDir, shardPath);
  if (claim && !existsSync(shardPath)) startLocalRecordUnlocked(projectDir, shardPath, claim);
  writeAuditBlockAtPath(projectDir, shardPath, block, expectedIdentity);
  const rules = claim?.rules;
  if (!claim || !rules) return;
  const evidence = auditShardBlocks(block).filter((part) => rules.takes(part));
  if (evidence.length > 0) {
    writeAuditBlockAtPath(projectDir, claim.tracked, evidence.map((part) => `${part}\n---\n`).join(""));
  }
}

function writeAuditBlockAtPath(
  projectDir: string,
  shardPath: string,
  block: string,
  expectedIdentity?: AuditAppendExpectation,
): void {
  // Every audit append funnels through here, so one barrier covers
  // appendAuditEntry, appendAuditEntryUnlocked, appendAuditEntryAtPathUnlocked
  // and appendAuditEntries: the ledger is authority evidence, and an observer
  // that appended to it would be minting the very receipts it came to read.
  refuseEngineObserverWrite("appendAuditBlockAtPath");
  const dir = dirname(shardPath);
  const projectAbs = resolve(projectDir);
  const projectReal = realpathSync(projectAbs);
  const rel = relative(projectAbs, resolve(shardPath));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing audit shard outside project: ${shardPath}`);
  }
  assertNoSymlinkInChainOrThrow(projectReal, rel);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  assertNoSymlinkInChainOrThrow(projectReal, rel);
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let fd: number | undefined;
  try {
    fd = openSync(
      shardPath,
      fsConstants.O_RDWR |
        fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        noFollow |
        fsConstants.O_NONBLOCK,
      0o666,
    );
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error(`Refusing non-regular audit shard: ${shardPath}`);
    // No nlink refusal on the ORDINARY append path: rsync --link-dest and
    // cp -al backup snapshots leave a live shard at nlink 2, and refusing it
    // here bricked every later gate/hook append framework-wide. A hardlink
    // aliases the same inode inside an already containment- and
    // symlink-chain-checked path, so it grants no redirect. The explicit
    // fork/merge path stays strict: readAuditSnapshot refuses a
    // multiply-linked main shard, and verifyExpectedPrefix below re-checks
    // during a merge append.
    if (expectedIdentity &&
        (opened.dev !== expectedIdentity.dev || opened.ino !== expectedIdentity.ino)) {
      throw new Error(`Audit shard changed after validation: ${shardPath}`);
    }
    const verifyExpectedPrefix = (): void => {
      if (!expectedIdentity) return;
      const current = fstatSync(fd as number);
      // Strict even for a sync client's upload link: a merge must prove the shard is shared with no other file.
      if (current.nlink !== 1) throw new Error(`Audit shard became multiply linked: ${shardPath}`);
      const prefix = Buffer.alloc(expectedIdentity.prefixLength);
      let offset = 0;
      while (offset < prefix.length) {
        const count = readSync(fd as number, prefix, offset, prefix.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      const hash = createHash("sha256").update(prefix.subarray(0, offset)).digest("hex");
      if (offset !== expectedIdentity.prefixLength || hash !== expectedIdentity.prefixHash) {
        throw new Error(`Audit shard prefix changed after validation: ${shardPath}`);
      }
    };

    // O_NOFOLLOW is not available on every platform and protects only the leaf.
    // Re-resolve after opening, require containment, and prove the pathname still
    // names the descriptor's inode before writing through the pinned descriptor.
    const verifyPathStillNamesDescriptor = (): void => {
      assertNoSymlinkInChainOrThrow(projectReal, rel);
      if (lstatSync(shardPath).isSymbolicLink()) {
        throw new Error(`Refusing symlinked audit shard: ${shardPath}`);
      }
      const currentReal = realpathSync(shardPath);
      if (currentReal !== projectReal && !currentReal.startsWith(`${projectReal}${sep}`)) {
        throw new Error(`Refusing audit shard outside project: ${shardPath}`);
      }
      const current = statSync(currentReal);
      if (current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error(`Audit shard changed while opening: ${shardPath}`);
      }
    };
    verifyPathStillNamesDescriptor();
    verifyExpectedPrefix();
    if (opened.size === 0) writeAll(fd, "# AI-DLC Audit Log\n");
    writeAll(fd, block);
    // If an attacker renamed the leaf/parent during the descriptor write, fail
    // the enclosing audit-first transaction instead of reporting a ledger row
    // that is no longer discoverable at the canonical path.
    verifyPathStillNamesDescriptor();
    verifyExpectedPrefix();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readAuditSnapshot(projectDir: string, shardPath: string): {
  bytes: Buffer;
  identity: AuditFileIdentity;
} {
  const projectReal = realpathSync(projectDir);
  const rel = relative(resolve(projectDir), resolve(shardPath));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing audit shard outside project: ${shardPath}`);
  }
  assertNoSymlinkInChainOrThrow(projectReal, rel);
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(shardPath, fsConstants.O_RDONLY | noFollow | fsConstants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    // Strict even for a sync client's upload link (acceptsSyncUploadLinks): a fork or merge must
    // prove the shard is shared with no other file; the ordinary append path above is already tolerant.
    if (!opened.isFile() || opened.nlink !== 1) {
      throw new Error(`Refusing non-regular or multiply-linked audit shard: ${shardPath}`);
    }
    const verify = (): void => {
      assertNoSymlinkInChainOrThrow(projectReal, rel);
      if (lstatSync(shardPath).isSymbolicLink()) {
        throw new Error(`Refusing symlinked audit shard: ${shardPath}`);
      }
      const real = realpathSync(shardPath);
      if (real !== projectReal && !real.startsWith(`${projectReal}${sep}`)) {
        throw new Error(`Refusing audit shard outside project: ${shardPath}`);
      }
      const current = statSync(real);
      if (current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error(`Audit shard changed while reading: ${shardPath}`);
      }
    };
    verify();
    const bytes = readFileSync(fd);
    verify();
    const after = fstatSync(fd);
    if (after.nlink !== 1 || after.size !== opened.size ||
        after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
        bytes.length !== opened.size) {
      throw new Error(`Audit shard changed while reading: ${shardPath}`);
    }
    return { bytes, identity: { dev: opened.dev, ino: opened.ino } };
  } finally {
    closeSync(fd);
  }
}

export function appendAuditEntryAtPathUnlocked(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string,
  shardPath: string,
): { appended: true; event: string; timestamp: string } {
  const entry = { eventType, fields };
  validateAuditEntry(entry);
  const ts = isoTimestamp();
  appendAuditBlockAtPath(
    projectDir,
    shardPath,
    renderAuditBlock(entry, ts, projectDir),
  );
  tapAuditMetric(eventType, fields, projectDir);
  tapQuestionLedger(eventType, fields, projectDir, shardPath);
  return { appended: true, event: eventType, timestamp: ts };
}

// Validate a related event set before touching disk, then append every block
// under one lock with one write. This is the audit-only transaction primitive
// for lifecycle pairs such as a synthetic single-stage STARTED/COMPLETED pair:
// a malformed later entry cannot leave an earlier entry committed, and no
// concurrent emitter can interleave between the blocks.
export function appendAuditEntries(
  entries: AuditEntryInput[],
  projectDir: string,
  intent?: string,
  space?: string,
): { appended: true; events: string[]; timestamps: string[] } {
  if (entries.length === 0) {
    throw new Error("appendAuditEntries requires at least one entry");
  }
  for (const entry of entries) validateAuditEntry(entry);

  const append = (): { appended: true; events: string[]; timestamps: string[] } => {
    const timestamps = entries.map(() => isoTimestamp());
    const payload = entries
      .map((entry, index) =>
        renderAuditBlock(entry, timestamps[index], projectDir)
      )
      .join("");
    const shardPath = auditFilePath(projectDir, intent, space);
    appendAuditBlockAtPath(projectDir, shardPath, payload);
    for (const entry of entries) {
      tapAuditMetric(entry.eventType, entry.fields, projectDir);
      tapQuestionLedger(entry.eventType, entry.fields, projectDir, shardPath);
    }
    return {
      appended: true,
      events: entries.map((entry) => entry.eventType),
      timestamps,
    };
  };

  // A caller may hold the same lock across this batch and its related state
  // write. In that transaction the validated one-write batch is already
  // serialized; attempting the non-reentrant acquisition would deadlock.
  if (holdsAuditLock(projectDir, intent, space)) return append();
  if (!acquireAuditLock(projectDir, undefined, undefined, intent, space)) {
    throw new Error("Failed to acquire audit lock after retries");
  }
  try {
    return append();
  } finally {
    releaseAuditLock(projectDir, intent, space);
  }
}

// Legacy CLI-style wrapper. Kept for backward compatibility with aidlc-state/aidlc-jump/
// aidlc-log/aidlc-bolt — they import this and catch exceptions. The
// main() caller below uses this same function but its catch block translates errors
// via jsonError (which exits).
export function handleAppend(
  eventType: string,
  fields: Record<string, string>,
  projectDir: string
): void {
  if (CLI_PROTECTED_EVENT_TYPES.has(eventType) && !directAuditEventsAllowed()) {
    refuseProtectedEvent(eventType);
  }
  const result = appendAuditEntry(eventType, fields, projectDir);
  jsonSuccess(result);
}

function handleAppendBatch(rawEntries: string, projectDir: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawEntries);
  } catch {
    throw new Error("append-batch entries must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("append-batch entries must be a non-empty JSON array");
  }
  const entries: AuditEntryInput[] = parsed.map((raw, index) => {
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      typeof (raw as { eventType?: unknown }).eventType !== "string" ||
      typeof (raw as { fields?: unknown }).fields !== "object" ||
      (raw as { fields?: unknown }).fields === null ||
      Array.isArray((raw as { fields?: unknown }).fields)
    ) {
      throw new Error(
        `append-batch entry ${index} must contain string eventType and object fields`
      );
    }
    const fields = (raw as { fields: Record<string, unknown> }).fields;
    if (Object.values(fields).some((value) => typeof value !== "string")) {
      throw new Error(`append-batch entry ${index} field values must be strings`);
    }
    return {
      eventType: (raw as { eventType: string }).eventType,
      fields: fields as Record<string, string>,
    };
  });
  // Same ownership floor as `append`: a batch must not smuggle an
  // authority-bearing receipt among diagnostic rows. The engine's own batch
  // callers must not smuggle a protected receipt among diagnostic rows. The
  // synthetic single-stage owner uses appendAuditEntries directly instead of
  // crossing this public CLI boundary.
  for (const entry of entries) {
    if (CLI_PROTECTED_EVENT_TYPES.has(entry.eventType) && !directAuditEventsAllowed()) {
      refuseProtectedEvent(entry.eventType);
    }
  }
  jsonSuccess(appendAuditEntries(entries, projectDir));
}

// --- Subcommand: append-raw ---

function handleAppendRaw(
  heading: string,
  body: string,
  projectDir: string
): void {
  if (hasUnsafeSingleLineCharacter(heading)) {
    jsonError("append-raw heading must be printable text on one physical line");
  }
  // A raw body is written verbatim, and every event query (findAllEvents,
  // auditBlockField) matches `**Event**:` lines anywhere in a block — so a raw
  // body carrying an `**Event**: <taxonomy event>` line IS that event to every
  // reader, timestamp and all. Refuse taxonomy names outright (canonical events
  // go through `append`, which validates ownership); non-taxonomy Event lines
  // (custom diagnostics) stay allowed — no query resolves them to authority.
  const expandedBody = redactProjectDirPrefix(
    maskSecretShapes(body.replace(/\\n/g, "\n")),
    projectDir,
  );
  const safeHeading = redactProjectDirPrefix(maskSecretShapes(heading), projectDir);
  for (const raw of expandedBody.split(/\r\n?|\n|\u2028|\u2029/)) {
    // The same optional bullet the field readers accept (exactAuditField).
    const line = raw.replace(/^-[ \t]*/, "");
    if (!line.startsWith("**Event**:")) continue;
    const value = line.slice("**Event**:".length).trim();
    // An empty label reads nothing on its own line; refuse it rather than
    // leave a reader to find the value on the next one.
    if (value === "") {
      jsonError("append-raw refuses a body with an empty **Event**: line; put the value on the same line.");
    }
    if (VALID_EVENT_TYPES.has(value)) {
      jsonError(
        `append-raw refuses a body carrying **Event**: ${value} - that line would register as a ` +
          "canonical audit event to every reader. Emit taxonomy events through their owning tool " +
          "(or `append` for diagnostic types); append-raw is for free-form notes only."
      );
    }
  }

  const ts = isoTimestamp();

  if (!acquireAuditLock(projectDir)) {
    jsonError("Failed to acquire audit lock after retries");
  }

  try {
    // Interpret literal \n sequences in the body as actual newlines
    let block = `\n## ${safeHeading}\n`;
    block += `**Timestamp**: ${ts}\n`;
    block += `${expandedBody}\n`;
    block += `\n---\n`;

    appendAuditBlockAtPath(projectDir, auditFilePath(projectDir), block);
  } finally {
    releaseAuditLock(projectDir);
  }

  jsonSuccess({ appended: true, heading, timestamp: ts });
}

// --- Subcommand: audit-fork ---
//
// audit-fork --slug <slug> [--project-dir <path>]
//
// Forks the main audit log into a Bolt's worktree on Bolt start. Byte-copies
// main audit so the worktree is self-contained at fork instant. Records the
// pre-emit byte-offset (Fork Boundary) and SHA-256 (Source Audit Hash) on
// AUDIT_FORKED so audit-merge can recover both at gate-approval time.
//
// Audit-of-intent semantics: a fresh or dead-partial redo emits AUDIT_FORKED to
// main BEFORE the mkdir + copy. A complete current fork returns as a no-op. If
// the disk operation fails after emit, additionally emit ERROR_LOGGED with
// [slug=<slug>] [fork-emitted:<ts>] so doctor can reconcile drift at
// observation time. Mirrors aidlc-worktree.ts pattern.
//
// Why this exists as a tool subcommand: same load-bearing rationale as
// aidlc-state.ts practices-promote — stage prose that names a write target
// gets the LLM (under `claude -p`) to hallucinate a permission policy and
// halt the workflow. Routing through a subcommand removes the LLM from the
// path entirely.

// The intent/space SELECTOR for a Bolt audit fork/merge pair: --intent <record>
// / --space <name> pin BOTH ends to one intent's audit shard + worktree mirror
// (vision §5). Omitted -> default-resolution (the active cursor), which is what
// the orchestrator threads today. Returns undefined when a flag is absent so the
// helpers default-resolve.
function parseSelectorFlags(args: string[]): { intent?: string; space?: string } {
  let intent: string | undefined;
  let space: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--intent" && i + 1 < args.length) {
      intent = args[i + 1];
      i++;
    } else if (args[i] === "--space" && i + 1 < args.length) {
      space = args[i + 1];
      i++;
    }
  }
  return { intent, space };
}

function parseSlugFlag(args: string[], subcommand: string): string {
  let slug: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--slug" && i + 1 < args.length) {
      slug = args[i + 1];
      i++;
    }
  }
  if (!slug) {
    jsonError(`Usage: ${aidlcDispatcherInvocation("audit")} ${subcommand} --slug <slug> [--project-dir <path>]`);
  }
  const err = validateBoltSlug(slug);
  if (err) {
    jsonError(err);
  }
  return slug;
}

function validateMergeDelta(delta: string): void {
  if (delta !== "" && !delta.endsWith("\n---\n")) {
    throw new Error("worktree audit delta ends with an incomplete block");
  }
  for (const block of delta.split(/\n---\n/).filter((part) => part.trim() !== "")) {
    const eventMatches = [...block.matchAll(/^(?:-\s*)?\*\*Event\*\*:\s*(.+)$/gm)];
    const timestampMatches = [...block.matchAll(/^(?:-\s*)?\*\*Timestamp\*\*:\s*(.+)$/gm)];
    if (eventMatches.length === 0) {
      const timestamps = block.match(/^(?:-\s*)?\*\*Timestamp\*\*:/gm) ?? [];
      if (timestamps.length !== 1) throw new Error("worktree audit delta has malformed note block");
      continue; // complete append-raw diagnostic note
    }
    if (eventMatches.length !== 1) throw new Error("worktree audit delta has duplicate Event fields");
    if (timestampMatches.length !== 1) {
      throw new Error("worktree audit delta must contain exactly one Timestamp field");
    }
    const eventType = eventMatches[0][1].trim();
    if (!VALID_EVENT_TYPES.has(eventType)) {
      throw new Error(`worktree audit delta contains unknown event ${eventType}`);
    }
    if (mergeEventIsProtected(eventType)) {
      throw new Error(`worktree audit delta contains protected authority event ${eventType}`);
    }
    const fields: Record<string, string> = {};
    for (const match of block.matchAll(/^(?:-\s*)?\*\*([^*]+)\*\*:\s*(.*)$/gm)) {
      const key = match[1].trim();
      if (key !== "Event" && key !== "Timestamp") fields[key] = match[2];
    }
    validateAuditEntry({ eventType, fields });
  }
}

function exactAuditField(block: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...block.matchAll(
    new RegExp(`^(?:-[ \\t]*)?\\*\\*${escaped}\\*\\*:[ \\t]*(.*)$`, "gm"),
  )];
  return matches.length === 1 ? matches[0][1].trim() : null;
}

interface CompleteAuditBlock {
  block: string;
  start: number;
  end: number;
}

interface AuditForkRecord extends CompleteAuditBlock {
  boundary: number;
  sourceHash: string;
  timestamp: string;
}

function completeAuditBlocks(content: string): CompleteAuditBlock[] {
  const separator = "\n---\n";
  const blocks: CompleteAuditBlock[] = [];
  let start = 0;
  while (start < content.length) {
    const separatorStart = content.indexOf(separator, start);
    if (separatorStart < 0) break;
    const end = separatorStart + separator.length;
    blocks.push({ block: content.slice(start, separatorStart), start, end });
    start = end;
  }
  return blocks;
}

function parseAuditForkBlock(block: CompleteAuditBlock, slug: string): AuditForkRecord | null {
  if (
    exactAuditField(block.block, "Event") !== "AUDIT_FORKED" ||
    exactAuditField(block.block, "Bolt slug") !== slug
  ) {
    return null;
  }
  const boundaryField = exactAuditField(block.block, "Fork Boundary");
  const sourceHash = exactAuditField(block.block, "Source Audit Hash");
  const timestamp = exactAuditField(block.block, "Timestamp");
  if (
    !boundaryField ||
    !/^\d+$/.test(boundaryField) ||
    !sourceHash ||
    !/^[0-9a-f]{64}$/.test(sourceHash) ||
    !timestamp
  ) {
    return null;
  }
  const boundary = Number(boundaryField);
  if (!Number.isSafeInteger(boundary) || boundary < 0) return null;
  return { ...block, boundary, sourceHash, timestamp };
}

function latestAuditFork(content: string, slug: string): AuditForkRecord | null {
  const blocks = completeAuditBlocks(content);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const fork = parseAuditForkBlock(blocks[i], slug);
    if (fork) return fork;
  }
  return null;
}

function forksCorrelate(left: AuditForkRecord, right: AuditForkRecord): boolean {
  return (
    left.boundary === right.boundary &&
    left.sourceHash === right.sourceHash &&
    left.timestamp === right.timestamp
  );
}

// The commit a Bolt worktree was created from, as `aidlc-worktree create` recorded
// it beside the worktree; null when the metadata is absent or does not name one.
function worktreeCreationCommit(wtPath: string): string | null {
  const metaPath = join(wtPath, ".aidlc", "worktree-meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(
      readRegularFileNoFollowOrThrow(metaPath, "worktree metadata").toString("utf-8"),
    ) as { baseCommit?: unknown };
    return typeof meta.baseCommit === "string" && /^[0-9a-f]{40,64}$/.test(meta.baseCommit)
      ? meta.baseCommit
      : null;
  } catch {
    return null;
  }
}

// A worktree checked out from a commit that carries the parent's audit starts
// with that file. It is the base's copy, not work the worktree did, exactly when
// the creation commit tracks the path and the checkout has not changed it (git
// compares after its own line-ending conversion). Anything else is the worktree's
// own: a row it wrote, a copy committed on its branch (equal to HEAD, not to the
// creation commit), an untracked file, or no readable creation commit.
function worktreeAuditInheritedFromBase(wtPath: string, wtAuditPath: string): boolean {
  const base = worktreeCreationCommit(wtPath);
  if (base === null) return false;
  const path = relative(wtPath, wtAuditPath).replaceAll("\\", "/");
  // The diff walks the checkout, whose nested audit path can pass Windows
  // MAX_PATH, so these calls opt in to long paths like the create that wrote it.
  const git = (args: string[]) =>
    spawnSync("git", [...GIT_PLATFORM_ARGS, "-C", wtPath, ...args], {
      encoding: "utf-8",
      timeout: LONG_SUBPROCESS_TIMEOUT_MS,
    }).status;
  return git(["cat-file", "-e", `${base}:${path}`]) === 0 &&
    git(["diff", "--quiet", base, "--", path]) === 0;
}

function matchingAuditMerge(
  content: string,
  slug: string,
  fork: AuditForkRecord,
): CompleteAuditBlock | null {
  for (const block of completeAuditBlocks(content)) {
    if (block.start < fork.end) continue;
    if (
      exactAuditField(block.block, "Event") !== "AUDIT_MERGED" ||
      exactAuditField(block.block, "Bolt slug") !== slug
    ) {
      continue;
    }
    const forkTimestamp = exactAuditField(block.block, "Fork Timestamp");
    if (forkTimestamp !== null) {
      if (forkTimestamp === fork.timestamp) return block;
      continue;
    }
    // Backward compatibility for receipts written before Fork Timestamp was
    // added: the boundary + source hash pair uniquely identifies the fork.
    if (
      exactAuditField(block.block, "Fork Boundary") === String(fork.boundary) &&
      exactAuditField(block.block, "Source Audit Hash") === fork.sourceHash
    ) {
      return block;
    }
  }
  return null;
}

function containsDeltaAtBlockBoundary(content: string, delta: string, after: number): boolean {
  if (delta === "") return false;
  let position = content.indexOf(delta, after);
  while (position >= 0) {
    if (position === after || content.slice(Math.max(0, position - 5), position) === "\n---\n") {
      return true;
    }
    position = content.indexOf(delta, position + 1);
  }
  return false;
}

function handleAuditFork(args: string[], projectDir: string): void {
  const slug = parseSlugFlag(args, "audit-fork");
  // Pin the main-side audit shard AND the worktree mirror to ONE intent so
  // audit-fork/merge operate on the same record (the SAME selector the state
  // fork used). recordPrefix is the worktree mirror's relative record dir
  // (null -> flat-legacy mirror, today's behaviour).
  const { intent, space } = parseSelectorFlags(args);
  const selection = resolveWorkflowSelection(projectDir, { intent, space });
  let wtPath: string;
  try {
    wtPath = resolveBoltIdentity(projectDir, slug, selection).dir;
  } catch (e) {
    if (e instanceof BoltIdentityError) jsonError(e.message);
    throw e;
  }
  const priorForkVerification = existsSync(wtPath)
    ? worktreeClaimBoundaryMatches(projectDir, wtPath, slug)
    : null;
  let scopeStamp: ReturnType<typeof requireLiveClaimForTeamUnit>;
  if (priorForkVerification) {
    validateLiveUnitScope(projectDir, slug);
    scopeStamp = priorForkVerification;
  } else {
    scopeStamp = requireLiveClaimForTeamUnit(projectDir, slug, {
      intent,
      space,
      walkingSkeletonMain: args.includes("--walking-skeleton-main"),
    });
  }
  const recordPrefix = relativeRecordDir(projectDir, intent, space);

  const mainAuditPath = auditFilePath(projectDir, intent, space);
  // A claim an earlier AI-DLC took kept this record in the tracked shard.
  startClaimLocalRecord(projectDir);

  // Pre-emit guards (fail clean before any audit side-effect).
  if (!existsSync(mainAuditPath)) {
    jsonError(`main audit not found at ${mainAuditPath}; start a workflow first (describe what to build, e.g. ${entrySkillInvocation()} "build the auth service")`);
  }
  if (!existsSync(wtPath)) {
    jsonError(
      `worktree directory not found at ${wtPath}; run ${aidlcDispatcherInvocation("worktree create")} first`
    );
  }

  if (!acquireAuditLock(projectDir, undefined, undefined, intent, space)) {
    jsonError("Failed to acquire audit lock after retries");
  }
  let boundary = 0;
  let sourceHash = "";
  let auditTs = "";
  let alreadyCurrent = false;
  let wtAuditPath = "";
  try {
    const projectReal = realpathSync(projectDir);
    const wtRel = relative(resolve(projectDir), resolve(wtPath));
    if (wtRel === "" || wtRel === ".." || wtRel.startsWith(`..${sep}`) || isAbsolute(wtRel)) {
      throw new Error(`worktree path is outside project: ${wtPath}`);
    }
    assertNoSymlinkInChainOrThrow(projectReal, wtRel);
    const wtReal = realpathSync(wtPath);
    const verifyWorktreeIdentity = (): void => {
      assertNoSymlinkInChainOrThrow(projectReal, wtRel);
      if (realpathSync(wtPath) !== wtReal) {
        throw new Error(`worktree path changed during audit-fork: ${wtPath}`);
      }
    };
    if (scopeStamp) {
      const wtClone = cloneIdPath(wtPath);
      verifyWorktreeIdentity();
      assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtClone));
      if (!existsSync(wtClone)) {
        // The worktree's engine folder, its .gitignore first (a code repo has none of AI-DLC's ignore lines).
        ensureWorkspaceEngineFolder(wtPath);
        mkdirSync(dirname(wtClone), { recursive: true });
        verifyWorktreeIdentity();
        assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtClone));
        const noFollow =
          typeof fsConstants.O_NOFOLLOW === "number"
            ? fsConstants.O_NOFOLLOW
            : 0;
        const bytes = Buffer.from(
          cloneIdFileContent(
            randomUUID().replace(/-/g, "").slice(0, 12),
            auditShardHostSegment(),
          ),
        );
        let cloneFd: number | undefined;
        try {
          cloneFd = openSync(
            wtClone,
            fsConstants.O_WRONLY |
              fsConstants.O_CREAT |
              fsConstants.O_EXCL |
              noFollow,
            0o600,
          );
          const identity = fstatSync(cloneFd);
          if (!identity.isFile()) {
            throw new Error("worktree clone id target is not a regular file");
          }
          writeSync(cloneFd, bytes, 0, bytes.length);
        } finally {
          if (cloneFd !== undefined) closeSync(cloneFd);
        }
        verifyWorktreeIdentity();
        assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtClone));
        const cloneReal = realpathSync(wtClone);
        const cloneRel = relative(wtReal, cloneReal);
        if (
          cloneRel === "" ||
          cloneRel === ".." ||
          cloneRel.startsWith(`..${sep}`) ||
          isAbsolute(cloneRel) ||
          !lstatSync(wtClone).isFile()
        ) {
          throw new Error("worktree clone id escaped the verified worktree");
        }
      }
    }
    // Fork and merge both select the worktree's clone ID exactly when the
    // state fork copied a claim stamp into that worktree.
    wtAuditPath = worktreeAuditFilePath(
      wtPath,
      recordPrefix,
      scopeStamp ? wtPath : projectDir,
    );
    startWorktreeLocalRecord(projectDir, wtAuditPath);

    const before = readAuditSnapshot(projectDir, mainAuditPath);
    if (existsSync(wtAuditPath)) {
      const existing = readAuditSnapshot(projectDir, wtAuditPath);
      const existingContent = existing.bytes.toString("utf-8");
      const existingFork = latestAuditFork(existingContent, slug);
      if (existingFork) {
        const mainContent = before.bytes.toString("utf-8");
        const mainFork = latestAuditFork(mainContent, slug);
        const expected = mainFork === null
          ? null
          : scopeStamp
            ? before.bytes.subarray(mainFork.start, mainFork.end)
            : before.bytes.subarray(0, mainFork.end);
        const unmergedWork = existingContent.slice(existingFork.end) !== "";
        if (!unmergedWork && mainFork && forksCorrelate(existingFork, mainFork) &&
          expected !== null && existing.bytes.equals(expected)) {
          boundary = existingFork.boundary;
          sourceHash = existingFork.sourceHash;
          auditTs = existingFork.timestamp;
          alreadyCurrent = true;
        } else if (!worktreeAuditInheritedFromBase(wtPath, wtAuditPath)) {
          // The worktree's own fork, with work after it or from another attempt.
          // A copy the checkout inherited from the base commit (a records commit
          // that already held fork rows for this Bolt) is forked over below instead.
          if (unmergedWork) {
            throw new Error(
              `worktree audit already exists at ${wtAuditPath} with unmerged work after ` +
                `AUDIT_FORKED; merge the delta with audit-merge, or discard the worktree`,
            );
          }
          if (!mainFork || !forksCorrelate(existingFork, mainFork)) {
            throw new Error(
              `worktree audit already exists at ${wtAuditPath}, but its AUDIT_FORKED row ` +
                `does not match the authoritative main row; discard the worktree before re-forking`,
            );
          }
          throw new Error(
            `worktree audit already exists at ${wtAuditPath}, but its fork prefix differs ` +
              `from main; discard the worktree before re-forking`,
          );
        }
      }
    }
    if (!alreadyCurrent) {
      boundary = before.bytes.length;
      sourceHash = createHash("sha256").update(before.bytes).digest("hex");
      const forkEntry = {
        eventType: "AUDIT_FORKED",
        fields: {
          "Bolt slug": slug,
          "Source Audit Hash": sourceHash,
          "Fork Boundary": String(boundary),
          ...claimAttemptFields(projectDir, slug),
        },
      };
      validateAuditEntry(forkEntry);
      auditTs = isoTimestamp();
      appendAuditBlockAtPath(
        projectDir,
        mainAuditPath,
        renderAuditBlock(forkEntry, auditTs, projectDir),
        {
          ...before.identity,
          prefixLength: boundary,
          prefixHash: sourceHash,
        },
      );
      tapAuditMetric("AUDIT_FORKED", forkEntry.fields, projectDir);

      // Worktree-local tools must append to the fork shard that audit-merge
      // consumes. Swarm worktrees share the parent clone token; claimed Unit
      // worktrees keep the fresh token minted above.
      const wtCloneIdPath = cloneIdPath(wtPath);
      const cloneBytes = scopeStamp
        ? readRegularFileNoFollowOrThrow(wtCloneIdPath, "worktree clone id")
        : readRegularFileNoFollowOrThrow(cloneIdPath(projectDir), "clone id");
      verifyWorktreeIdentity();
      assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtCloneIdPath));
      ensureWorkspaceEngineFolder(wtPath);
      mkdirSync(dirname(wtCloneIdPath), { recursive: true });
      verifyWorktreeIdentity();
      assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtCloneIdPath));
      writeBufferAtomic(wtCloneIdPath, cloneBytes);
      verifyWorktreeIdentity();
      const mainAfterForkSnapshot = readAuditSnapshot(projectDir, mainAuditPath);
      if (mainAfterForkSnapshot.identity.dev !== before.identity.dev ||
          mainAfterForkSnapshot.identity.ino !== before.identity.ino) {
        throw new Error("main audit changed identity during audit-fork");
      }
      const mainAfterFork = mainAfterForkSnapshot.bytes;
      const worktreeForkBytes = scopeStamp
        ? (() => {
            const mainFork = latestAuditFork(mainAfterFork.toString("utf-8"), slug);
            if (!mainFork) throw new Error("main audit is missing the emitted AUDIT_FORKED row");
            return mainAfterFork.subarray(mainFork.start, mainFork.end);
          })()
        : mainAfterFork;
      verifyWorktreeIdentity();
      assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtAuditPath));
      mkdirSync(dirname(wtAuditPath), { recursive: true });
      verifyWorktreeIdentity();
      assertNoSymlinkInChainOrThrow(wtReal, relative(wtPath, wtAuditPath));
      writeBufferAtomic(wtAuditPath, worktreeForkBytes);
      verifyWorktreeIdentity();
    }
  } catch (e) {
    const message = e instanceof Error ? errorMessage(e) : String(e);
    try {
      if (auditTs !== "") {
        appendAuditEntryUnlocked(
          "ERROR_LOGGED",
          {
            Tool: "aidlc-audit",
            Command: "audit-fork",
            Error: `[slug=${slug}] [fork-emitted:${auditTs}] ${message}`,
          },
          projectDir,
          intent,
          space,
        );
      }
    } finally {
      releaseAuditLock(projectDir, intent, space);
    }
    jsonError(message);
  }
  releaseAuditLock(projectDir, intent, space);

  jsonSuccess({
    emitted: "AUDIT_FORKED",
    slug,
    source_audit_hash: sourceHash,
    fork_boundary: boundary,
    worktree_audit: wtAuditPath,
    audit_timestamp: auditTs,
    ...(alreadyCurrent
      ? {
          already_current: true,
          message: "audit fork already exists and is current; no changes made",
        }
      : {}),
  });
}

// --- Subcommand: audit-merge ---
//
// audit-merge --slug <slug> [--project-dir <path>]
//
// Merges a Bolt's worktree audit deltas back into the main audit on gate
// approval. Recovers Fork Boundary + Source Audit Hash from the worktree's
// AUDIT_FORKED entry, sanity-checks the prefix-hash against main audit's
// current first-`boundary` bytes (refuses on mismatch — catches mid-Bolt
// tampering or main-audit truncation), then appends the post-fork delta and
// emits AUDIT_MERGED.
//
// Delta detection is parse-driven: locate the AUDIT_FORKED block in the
// worktree audit, take everything after that block's "\n---\n" separator.
// The Fork Boundary field is used solely as the prefix-hash anchor, NOT for
// delta math (the worktree audit's copy of AUDIT_FORKED extends beyond
// `boundary` by the entry's own size; trusting `boundary` for delta-start
// would duplicate AUDIT_FORKED on merge-back).
//
// Lock budget: extended from acquireAuditLock's 5s default to 20s
// (200 retries × 100ms) to absorb N=4-8 Bolt-merge contention in workshop
// scenarios.
//
// One lock guards prefix validation, retry detection, and the combined
// delta+AUDIT_MERGED append. The retry pre-check runs immediately before that
// append; post-write verification order stays unchanged.

function handleAuditMerge(args: string[], projectDir: string): void {
  const slug = parseSlugFlag(args, "audit-merge");
  // Same selector the state/audit fork used -> the SAME intent record on both
  // ends (vision §5). recordPrefix pins the worktree audit mirror.
  const { intent, space } = parseSelectorFlags(args);
  const recordPrefix = relativeRecordDir(projectDir, intent, space);

  const mainAuditPath = auditFilePath(projectDir, intent, space);
  const selection = resolveWorkflowSelection(projectDir, { intent, space });
  let wtPath: string;
  try {
    wtPath = resolveBoltIdentity(projectDir, slug, selection).dir;
  } catch (e) {
    if (e instanceof BoltIdentityError) jsonError(e.message);
    throw e;
  }
  const scopeStamp = requireLiveClaimForTeamUnit(projectDir, slug, {
    intent,
    space,
    walkingSkeletonMain: true,
  });
  const wtAuditPath = worktreeAuditFilePath(
    wtPath,
    recordPrefix,
    scopeStamp ? wtPath : projectDir,
  );
  // A Bolt an earlier AI-DLC forked kept both records in the tracked shards.
  startClaimLocalRecord(projectDir);
  if (acquireAuditLock(projectDir, undefined, undefined, intent, space)) {
    try {
      startWorktreeLocalRecord(projectDir, wtAuditPath);
    } finally {
      releaseAuditLock(projectDir, intent, space);
    }
  }

  if (!existsSync(wtAuditPath)) {
    jsonError(`worktree audit not found at ${wtAuditPath}; nothing to merge`);
  }
  if (!existsSync(mainAuditPath)) {
    jsonError(`main audit not found at ${mainAuditPath}; start a workflow first (describe what to build, e.g. ${entrySkillInvocation()} "build the auth service")`);
  }

  const wtSnapshot = readAuditSnapshot(projectDir, wtAuditPath);
  const wtContent = wtSnapshot.bytes.toString("utf-8");

  const fork = latestAuditFork(wtContent, slug);
  if (!fork) {
    jsonError(`worktree audit missing AUDIT_FORKED entry for slug ${slug}`);
  }

  const boundary = fork.boundary;
  const sourceHash = fork.sourceHash;
  const forkTs = fork.timestamp;
  // forkTs anchors the audit-of-intent correlation tag for any post-emit
  // failure on this merge — doctor joins this back to the matching
  // AUDIT_FORKED row in main audit by exact-string timestamp match.

  const delta = wtContent.slice(fork.end);
  try {
    validateMergeDelta(delta);
  } catch (error) {
    jsonError(`refusing malformed or unauthorized worktree audit delta: ${errorMessage(error)}`);
  }

  // Acquire outer lock with extended budget for parallel-Bolt contention.
  // The compound backstop accommodates valid live merge work. Explicit
  // AIDLC_AUDIT_LOCK_RETRIES / AIDLC_AUDIT_LOCK_RETRY_MS values still control
  // acquisition, including short lock-timeout calibration cases.
  const lockRetries = parseInt(
    process.env.AIDLC_AUDIT_LOCK_RETRIES ??
      String(Math.ceil(LONG_SUBPROCESS_TIMEOUT_MS / 100)),
    10,
  );
  const lockRetryMs = parseInt(
    process.env.AIDLC_AUDIT_LOCK_RETRY_MS ?? "100",
    10,
  );
  if (!acquireAuditLock(projectDir, lockRetries, lockRetryMs, intent, space)) {
    jsonError(
      `Failed to acquire audit lock after ${lockRetries} × ${lockRetryMs}ms = ${(lockRetries * lockRetryMs / 1000).toFixed(1)}s retries; another merge in flight?`
    );
  }

  // Atomic critical section: retry pre-check + delta + AUDIT_MERGED run under a
  // single lock acquisition. The catch path uses the unlocked append variant
  // because we still hold that lock.
  //
  // Failure-mode worth flagging for doctor: appendAuditBlockAtPath can throw
  // during its verification after the combined bytes landed. The catch path
  // emits ERROR_LOGGED with [slug=<slug>] [fork-emitted:<forkTs>] correlation
  // tags; the next retry's pre-check then observes the receipt or exact delta
  // and does not append it again.
  let entriesMerged = 0;
  let result: { timestamp: string };
  let alreadyMerged = false;
  try {
    // Validate the main prefix only after acquiring the same lock that protects
    // the append. The prior pre-lock read allowed another writer to change the
    // ledger between validation and merge.
    const mainSnapshot = readAuditSnapshot(projectDir, mainAuditPath);
    const mainBuf = mainSnapshot.bytes;
    const wtCurrent = readAuditSnapshot(projectDir, wtAuditPath);
    if (wtCurrent.identity.dev !== wtSnapshot.identity.dev ||
        wtCurrent.identity.ino !== wtSnapshot.identity.ino ||
        !wtCurrent.bytes.equals(wtSnapshot.bytes)) {
      throw new Error("worktree audit changed while merge was preparing; retry the merge");
    }

    // The worktree copy is writable and cannot authoritatively choose how much
    // of main to validate. Recover the matching fork row from main and require
    // every correlation field to agree before trusting the boundary.
    const mainContent = mainBuf.toString("utf-8");
    const mainFork = latestAuditFork(mainContent, slug);
    if (!mainFork) throw new Error(`main audit is missing AUDIT_FORKED for slug ${slug}`);
    if (!forksCorrelate(fork, mainFork)) {
      throw new Error("worktree AUDIT_FORKED metadata does not match the authoritative main row");
    }
    if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary > mainBuf.length) {
      throw new Error(`invalid Fork Boundary ${boundary} for ${mainBuf.length}-byte main audit`);
    }
    const prefixLen = boundary;
    const prefixHash = createHash("sha256")
      .update(mainBuf.subarray(0, prefixLen))
      .digest("hex");
    if (prefixHash !== sourceHash) {
      if (mainBuf.length < boundary) {
        throw new Error(
          `main audit prefix-hash does not match recorded Source Audit Hash ` +
            `(expected at least ${boundary} bytes, got ${mainBuf.length}); ` +
            `refusing to merge (main-audit truncation suspected)`,
        );
      }
      throw new Error(
        `main audit prefix-hash at byte ${boundary} does not match recorded Source Audit Hash; ` +
          `refusing to merge (mid-Bolt tampering suspected)`,
      );
    }
    const trimmed = delta.trim();
    if (trimmed !== "") entriesMerged = delta.split(/\n---\n/).filter((b) => b.trim()).length;
    const existingMerge = matchingAuditMerge(mainContent, slug, mainFork);
    const deltaAlreadyPresent = containsDeltaAtBlockBoundary(
      mainContent,
      delta,
      mainFork.end,
    );
    if (existingMerge || deltaAlreadyPresent) {
      // The earlier merge carried the delta's review records with its rows; a
      // retry after that has nothing left to carry and must stay idempotent
      // even once the worktree is gone.
      alreadyMerged = true;
      result = {
        timestamp: existingMerge
          ? exactAuditField(existingMerge.block, "Timestamp") ?? forkTs
          : forkTs,
      };
    } else {
      // The review records the delta's REVIEW_COMPLETED rows name travel with
      // the rows, under the same lock and before any row lands: main must never
      // hold a completion pointing at a record it does not have. Paired to
      // their requests, digest-verified from the worktree, exclusive on main.
      if (recordPrefix !== null) {
        mergeReviewRecordsFromDelta(
          delta,
          worktreeDocsDir(wtPath, recordPrefix),
          join(projectDir, ...recordPrefix.split("/")),
        );
      }
      const mergedEntry = {
        eventType: "AUDIT_MERGED",
        fields: {
          "Bolt slug": slug,
          "Entries Merged": String(entriesMerged),
          "Source Audit Hash": sourceHash,
          "Fork Boundary": String(boundary),
          "Fork Timestamp": forkTs,
        },
      };
      validateAuditEntry(mergedEntry);
      const mergedTimestamp = isoTimestamp();
      // Delta and receipt share one descriptor-pinned append, so no unsafe raw
      // append can bypass the normal shard protections or interleave between them.
      appendAuditBlockAtPath(
        projectDir,
        mainAuditPath,
        delta + renderAuditBlock(mergedEntry, mergedTimestamp, projectDir),
        {
          ...mainSnapshot.identity,
          prefixLength: boundary,
          prefixHash: sourceHash,
        },
      );
      tapAuditMetric("AUDIT_MERGED", mergedEntry.fields, projectDir);
      result = { timestamp: mergedTimestamp };
    }
  } catch (e) {
    const message = e instanceof Error ? errorMessage(e) : String(e);
    // We still hold the outer lock in the catch path. Use the unlocked
    // variant so we don't release-and-reacquire (which would race against
    // any concurrent merger waiting for our lock). Release in finally below.
    try {
      appendAuditEntryUnlocked(
        "ERROR_LOGGED",
        {
          Tool: "aidlc-audit",
          Command: "audit-merge",
          Error: `[slug=${slug}] [fork-emitted:${forkTs}] ${message}`,
        },
        projectDir,
        intent,
        space,
      );
    } finally {
      releaseAuditLock(projectDir, intent, space);
    }
    jsonError(message);
  }
  releaseAuditLock(projectDir, intent, space);

  jsonSuccess({
    emitted: "AUDIT_MERGED",
    slug,
    entries_merged: entriesMerged,
    source_audit_hash: sourceHash,
    fork_boundary: boundary,
    audit_timestamp: result.timestamp,
    ...(alreadyMerged
      ? {
          already_merged: true,
          message: "audit merge already applied; no changes made",
        }
      : {}),
  });
}

// --- Subcommand: history ---

function handleHistory(args: string[], projectDir: string): void {
  let stage: string | undefined;
  let limit: number | undefined;
  const events = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!["--stage", "--event", "--limit"].includes(flag)) {
      jsonError(`Unknown history argument: ${flag}`);
    }
    const value = args[i + 1];
    if (!value || value.startsWith("--")) jsonError(`${flag} expects a value.`);
    if (flag === "--stage") stage = value;
    if (flag === "--event") events.add(value);
    if (flag === "--limit") {
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        jsonError("--limit must be a positive integer.");
      }
      limit = Number(value);
    }
  }
  try {
    const rows = sortAttemptEvents(readActiveAuditShardEvents(projectDir, { includeNotes: true }));
    const history = rows.map((row, index) => {
      const entry = {
        timestamp: row.timestamp,
        event: row.event,
        ...(attemptEventIsCrossShardTied(rows, index) ? { unordered: true } : {}),
      };
      if ("heading" in row) {
        return { ...entry, heading: row.heading, text: row.text };
      }
      return { ...entry, fields: rowFields(row.block) };
    }).filter(
      (entry) => (stage === undefined || ("fields" in entry && entry.fields.Stage === stage)) &&
        (events.size === 0 || events.has(entry.event)),
    );
    jsonSuccess({
      data_notice: UNTRUSTED_AUDIT_NOTICE,
      events: limit === undefined ? history : history.slice(-limit),
    });
  } catch (e) {
    jsonError(errorMessage(e));
  }
}

function rowFields(block: string): Record<string, string> {
  const fields: Record<string, string> = Object.create(null);
  for (const match of block.matchAll(/^(?:- )?\*\*([^*\n]+)\*\*:/gm)) {
    const name = match[1];
    if (name !== "Timestamp" && name !== "Event") {
      fields[name] = auditBlockField(block, name)!;
    }
  }
  return fields;
}

// --- Subcommand: turns ---

// The person's turns with what they sent. The committed audit keeps no words
// (#1505): they live in this machine's message record, which the row names by
// its Message Id, so they read only here. A record expires after a day and
// never leaves the clone that wrote it, so an older turn, or one from another
// clone, says its words are not here. A record from another chat is never
// joined to a row. Read-only, and deliberately not a delegate's verb.
function handleTurns(args: string[], projectDir: string): void {
  const { readMessage } = require("./aidlc-message-store.ts") as typeof import("./aidlc-message-store.ts");
  let limit: number | undefined;
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--limit") jsonError(`Unknown turns argument: ${args[i]}`);
    const value = args[i + 1];
    if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      jsonError("--limit must be a positive integer.");
    }
    limit = Number(value);
  }
  try {
    const rows = sortAttemptEvents(readActiveAuditShardEvents(projectDir));
    const turns = rows.flatMap((row) => {
      if ("heading" in row || row.event !== "HUMAN_TURN") return [];
      const fields = rowFields(row.block);
      const id = fields["Message Id"];
      const record = id ? readMessage(projectDir, id) : null;
      const sameChat = record !== null && (record.session ?? undefined) === (fields.Session || undefined);
      return [{
        timestamp: row.timestamp,
        fields,
        ...(sameChat
          ? {
            message: {
              at: record.at,
              source: record.source,
              text: record.text,
              words: record.words,
              picker: record.picker,
              ...(record.cut ? { cut: true } : {}),
            },
          }
          : { message: null, message_unavailable: id ? "not on this machine, or expired" : "no message record" }),
      }];
    });
    jsonSuccess({
      data_notice: UNTRUSTED_AUDIT_NOTICE,
      turns: limit === undefined ? turns : turns.slice(-limit),
    });
  } catch (e) {
    jsonError(errorMessage(e));
  }
}

// --- CLI entry point ---

export function main(argv: string[]): void {
  // A turn Claude Code started itself is settled before this command reads a turn.
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  const rawArgs = argv;

  // Extract --project-dir before general parsing
  let projectDirArg: string | undefined;
  const filteredArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--project-dir" && i + 1 < rawArgs.length) {
      projectDirArg = rawArgs[i + 1];
      i++; // skip the value
    } else {
      filteredArgs.push(rawArgs[i]);
    }
  }

  const projectDir = resolveProjectDir(projectDirArg);
  const subcommand = filteredArgs[0];

  if (!subcommand) {
    jsonError(`Usage: ${aidlcDispatcherInvocation("audit")} <append|append-batch|append-raw|history|turns|audit-fork|audit-merge> [args...]`);
  }

  switch (subcommand) {
    case "history":
      handleHistory(filteredArgs.slice(1), projectDir);
      break;

    case "turns":
      handleTurns(filteredArgs.slice(1), projectDir);
      break;

    case "append": {
      const eventType = filteredArgs[1];
      if (!eventType) {
        jsonError(`Usage: ${aidlcDispatcherInvocation("audit")} append <event-type> [--field key=value ...]`);
      }
      refuseReservedCliEvent(eventType);
      const fields = parseFieldArgs(rawArgs);
      handleAppend(eventType, fields, projectDir);
      break;
    }

    case "append-batch": {
      const entries = filteredArgs[1];
      if (!entries) {
        jsonError(`Usage: ${aidlcDispatcherInvocation("audit")} append-batch <entries-json>`);
      }
      refuseReservedCliBatch(entries);
      handleAppendBatch(entries, projectDir);
      break;
    }

    case "append-raw": {
      const heading = filteredArgs[1];
      const body = filteredArgs[2];
      if (!heading || !body) {
        jsonError(
          `Usage: ${aidlcDispatcherInvocation("audit")} append-raw <heading> <body>`
        );
      }
      handleAppendRaw(heading, body, projectDir);
      break;
    }

    case "audit-fork":
      handleAuditFork(filteredArgs.slice(1), projectDir);
      break;

    case "audit-merge":
      handleAuditMerge(filteredArgs.slice(1), projectDir);
      break;

    default:
      jsonError(`Unknown subcommand: ${subcommand}. Expected: append, append-batch, append-raw, history, turns, audit-fork, audit-merge`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
