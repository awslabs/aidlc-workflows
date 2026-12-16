// Stop hook: enforce the forwarding loop on turn-end.
//
// This is one of the framework's flow-altering hooks. The advisory hooks
// observe (audit, sensors, statusline, state
// validation) and always exit 0. The run-sensors hook in particular carries
// an explicit advisory contract: it NEVER returns {decision: block} (its own
// contract, asserted by t95 Case 7 — not a framework ban). This hook is a
// DIFFERENT, sanctioned contract: it may emit {"decision":"block", ...} to
// keep the forwarding loop running until the engine says `done` where the
// work carries on by itself.
//
// Why it exists. The forwarding loop is the conductor (LLM) calling the engine
// for the next move, acting on it, and reporting. Under autonomous
// Construction, or in a run nobody attends (AIDLC_UNATTENDED=1), no person is
// there to carry the work on when the conductor forgets to consult the engine,
// so when the conductor tries to end its turn this hook runs the engine
// (`aidlc-orchestrate next`) and, if a directive is still PENDING, blocks the
// stop and injects the directive back via `reason`. In an attended, gated run
// the person is there, and the record cannot tell their question asked in
// prose from a quit, so the turn ends (carve-out 12). A turn end the record
// already settles asks the engine nothing: work parked where it stands by a
// park that ends the turn, and a conversational turn (carve-out 7), are let go
// before the probe, which at a team's project starts many git processes. A
// problem the engine hit is said once in any run: off Copilot at a turn end
// that asks the engine, on Copilot from its retained step.
// On Claude Code's interactive CLI a stop it lets
// through that ends the turn also shows the chat's marked lines kept for the
// reply, as the stop's one line (showKeptLines).
//
// The reason is ONE PLAIN LINE naming where the work carries on ("AI-DLC is
// carrying on with Requirements Analysis."). Hosts show it to the person
// (Claude Code prints it under its own hook label: "Stop hook feedback" from
// 2.1.163, where the line goes as additionalContext, "Stop hook error" before
// that and for a problem, see blockStop), so it carries no command,
// slug or receipt; the conductor's steps for it live in the orchestrator skill
// and in the session-start context, which is sent again after a compaction.
// It is never an override-shaped instruction. That is the security property:
// override-shaped directives are refused by the conductor's own safety
// training, so a buggy or compromised engine can only ever CONTINUE sanctioned
// work, never hijack the session.
//
// Two bounds keep a stuck loop from trapping the session (a stuck block is the
// ONE way to trap a session, so this is the safety-critical part):
//   1. `stop_hook_active` — Claude Code sets this true when the current stop is
//      itself the product of a prior Stop-hook block. We read it as a signal
//      that we are already inside a blocked sequence.
//   2. A NO-PROGRESS counter — consecutive blocks with no intervening workflow
//      advance (the stable state digest and pending-directive fingerprint are both
//      unchanged). It is persisted across the rapid-fire blocks in a transient
//      file under <record>/.aidlc-engine/stop-hook/. Under a no-progress ceiling
//      exposed as CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, once the count reaches the cap
//      we LET GO (allow the stop). The default ceiling is run-mode aware: an
//      autonomous Construction run keeps the long ceiling (8, the loop must run
//      to completion with no human to release it), while a gated run nobody
//      attends uses a low ceiling (2, issue #365 itself recommends BLOCK_CAP=2
//      as the workaround). When workflow state or the pending
//      directive advances, the signature changes and the counter resets to 1,
//      so a healthy loop is never throttled.
//
// Twelve turn-stop carve-outs keep the hook from punishing a turn that ended
// for a legitimate wait (human input, background work, or conversation):
//   1. The Esc interrupt is FREE: Stop hooks do not fire on user interrupt, so
//      an Esc can never be trapped — no code needed for that case.
//   2. The interactive GATE is not free: the Stop hook DOES fire when the
//      conductor ends its turn to await an `AskUserQuestion` answer. At an
//      approval gate ([?] awaiting-approval) or in the Request-Changes loop
//      ([R] revising) the engine still returns a pending run-stage (the stage is
//      in-flight: currentIsInFlight in aidlc-orchestrate.ts), so without a
//      carve-out the hook would block and spam the forwarding-loop nudge
//      until the cap bleeds out. So when the current stage's checkbox (or, in
//      team-owned Unit work, the active Unit's gate) is positively [?]/[R] we
//      ALLOW the stop (isHumanWaitStop below), until the person's reply to
//      the open gate is on record: then the wait is over and their choice is
//      owed. A reply the agent answered by showing the gate again (the change
//      they asked for made, a review they asked for run) is a wait again, by
//      carve-out 10. Positive-confirmation only and fail-closed: stateless
//      cases fall through to the cap-bounded block.
//   3. A mid-stage CLARIFYING QUESTION parks the stage at [-] in-progress — the
//      same state as a lazy quit, so [-] alone can't be carved out. But the
//      conductor must write a `<slug>-questions.md` with blank [Answer]: tags
//      before asking (stage-protocol.md §3); an unanswered tag is a positive
//      signal that a question is pending, so we ALLOW the stop then too
//      (isPendingQuestionStop below). The active directive stage selects the
//      questions file because a unit-major walk can run ahead of Current Stage.
//      Under autonomous Construction it allows the stop while a person is
//      there; an unattended driver (AIDLC_UNATTENDED=1) stays guarded except
//      for unit-major code-generation's mandatory Plan Approval. Any miss falls
//      through to the cap-bounded block, so a genuine mid-stage quit is still
//      nudged.
//   4. A LOGGED NON-GATE QUESTION has a current-stage (or, in a unit-major walk
//      or at a Unit's checkpoint, active-stage) DECISION_RECORDED with no
//      later answer (nextOpenDecision: QUESTION_ANSWERED, a checkpoint's own
//      event such as SUMMARY_CONFIRMATION_RECORDED or PLAN_APPROVAL_RECORDED,
//      or the gate row of a Swarm Batch / Construction Unit Approval). This is
//      the positive signal for structured questions that do not live in the
//      stage questions file (notably the learnings ritual), and for harnesses
//      that render questions as prose.
//      Like the pending-file carve-out, it is limited to [-]. Under autonomous
//      Construction it allows any logged question while a person is there;
//      an unattended driver (AIDLC_UNATTENDED=1) has nobody to answer, so
//      there it allows only a checkpoint question (the verification command,
//      a plan approval, a summary confirmation, a Construction policy change).
//   5. An IN-FLIGHT COMPOSE gate is positively signalled by the engine's open
//      compose question (its published step). Under autonomous Construction
//      it allows the stop while a person is there; an unattended driver
//      (AIDLC_UNATTENDED=1) has nobody to answer the gate.
//   6. An IN-FLIGHT BACKGROUND SUBAGENT is positively signalled by a fresh
//      session-scoped ledger entry added after background dispatch acceptance
//      and removed one-at-a-time on SubagentStop. Under autonomous Construction
//      it allows the stop while a person is there (the helper's completion
//      carries the work on); an unattended driver (AIDLC_UNATTENDED=1) keeps
//      the loop alive.
//   7. A CONVERSATIONAL turn ends with the human's last prompt answered and NO
//      workflow-engine engagement (the conductor ran neither aidlc-orchestrate
//      nor aidlc-state since that prompt). Issue #365's broader reading: a human
//      who just wants to CHAT mid-workflow should not be nudged at all. We ALLOW
//      the stop when the most recent genuine human prompt was answered with zero
//      engine calls (isConversationalStop below). ONE predicate, THREE
//      evidence sources: the harness TRANSCRIPT where the Stop payload delivers
//      `transcript_path` (Claude, Codex; on Claude a message typed while the
//      agent worked is a queued attachment, read too), the `.aidlc-engine/human-turn` vs
//      `.aidlc-engine/engine-touch` MARKER mtimes where it does not (Kiro IDE, Kiro CLI,
//      opencode - these expose no turn history to a hook at all, so the framework
//      writes the two facts itself on the mint and engine seams), and on
//      Copilot the session's active-directive marker, which keeps the same two
//      facts as sequence numbers (consumeCopilotConversation). Off Copilot it
//      is read before the engine is asked, with no helper of the chat left
//      running, so a conversational turn end starts no engine; on Copilot,
//      which asks no engine, it is read in its place below. The probe skips its
//      touch (STOP_HOOK_PROBE_ENV), so it moves no mark a later stop reads.
//      POSITIVE-CONFIRMATION only and fail-closed on every path: any engine call
//      in the responding turn (one a validated terminal result settles
//      excepted), an unreadable transcript, a missing marker, no human prompt
//      found, or any parse miss falls through to the cap-bounded block.
//      Autonomous Construction is read the same way: a person who writes
//      mid-run is present (the hook's own continuation is a host turn and never
//      moves the human-turn marker), and every turn of an unattended run touches
//      the engine, so nothing there is released by it. An unattended driver
//      (AIDLC_UNATTENDED=1) has nobody present, and a prompt it submits reads as
//      a person's, so under autonomy it keeps the old guard. It only ever
//      ALLOWS; it can never block more. Both paths, and Copilot's sequences,
//      count a `log answer` / `log review` / `log link` the logger marked as
//      the stage's work going on (#2400), from the one rule beside
//      markEngineTouch (markStageWorkLogged, isStageWorkLogCall,
//      stageWorkLogged, engineMarkedSincePersonSpoke); Plan Approval and
//      guard-recovery answers are not among them.
//        NOT FULL PARITY. The marker path answers the same question more
//        COARSELY than the transcript: it is blind to aidlc-jump / aidlc-bolt /
//        aidlc-swarm and the mutating aidlc-state verbs, which the transcript
//        DOES count as engagement, because none of those tools touch the engine
//        marker. A conductor that jumps the pointer and then quits is released
//        here and blocked on Claude. Narrow but real; see the coverage-gap note
//        on markEngineTouch in aidlc-lib.ts.
//   8. A RESUME CHOICE has a state-bound active-directive marker with kind
//      `ask` and resume status `waiting`. On the shared non-Copilot path we must
//      read this latch BEFORE probing `next`, because the probe publishes its
//      own sessionless directive and can overwrite the `ask` kind. We ALLOW the
//      stop while the human chooses how to resume. Under autonomous
//      Construction it allows the stop while a person is there; an unattended
//      driver (AIDLC_UNATTENDED=1) falls through to the cap-bounded block.
//   9. A GUARD RECOVERY question may wait for a remedy selection or follow-up
//      feedback after a refused report. Its state-bound shared ask marker must
//      survive the Stop hook's own `next` probe. Allow that wait before probing,
//      including under autonomous Construction when the guard requires human
//      input. Once the response is ready, continuation is enforced again.
//  10. A STEP THAT ENDS THE TURN: the last step the engine handed out was an
//      `ask` (where new work goes, which plan to start it with), a print the
//      agent stops after (status, a setting, a scope change), or the approval
//      gate shown again (the gate-only step, or a report that revalidates the
//      open gate), and the person has not written since (turnEndIsOpen). The probe's own `next`, or
//      Copilot's retained step,
//      would hand back the work in progress, so this is read before either.
//  11. The CONSTRUCTION AUTONOMY QUESTION: the probed run-stage, or any rules
//      part leading to it (the probe restarts the rules at part 1), still
//      offers the choice between continuing automatically and reviewing each
//      checkpoint (construction_policy.offer_autonomy, offer_autonomy on a
//      part), so no choice is on record. The protocol asks it without logging a
//      question, so this is its only positive signal. On a rules part the
//      agent's own active-directive marker (which the probe never overwrites)
//      says whether it reached the step that asks: only a marker at the
//      run-stage lets the turn end; a marker at a rules part is a delivery
//      still under way, pending work. Copilot's retained step does not carry
//      the offer.
//  12. AN ATTENDED, GATED RUN: none of the above says the agent waits, and a
//      person is there (no AIDLC_UNATTENDED=1, Construction not autonomous).
//      The record cannot tell a question asked in prose from a mid-stage quit,
//      and the line was wrong for the first (Kiro CLI v3 showed it as the agent
//      speaking while it waited), so the turn ends: the question stays on
//      screen, and the person's next message carries the work on. Only where
//      the work carries on by itself, autonomous Construction or a run nobody
//      attends, does the cap-bounded block still hand the work back. One stop
//      is not let go here or by point 7: a Codex turn that handed a helper work
//      and neither waited for it nor got its answer back (TurnReading). Codex
//      starts no turn when the helper finishes, so the block carries it on.
//
// No-op outside AIDLC. With no active workflow (no aidlc-state.md under the
// project dir) we exit 0 immediately. A non-AIDLC session is NEVER blocked. Any
// unexpected error also falls through to allow the stop - failing open is the
// only safe failure mode for a hook that can otherwise trap a turn.

import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "../tools/aidlc-runtime-budget.ts";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import {
  hookStandsOutside,
  enterHookWorkflow,
  ActiveDirectiveLockContendedError,
  clearSessionIntentHandoff,
  boundDirectiveMessage,
  claudeQueuedMessageOrigin,
  composeGateOpen,
  consumeCopilotConversation,
  copilotStopEvidence,
  docsRoot,
  errorMessage,
  findIntentByUuid,
  findStageBySlug,
  listIntents,
  parseRecordIntentKey,
  effectiveUnitGateRhythm,
  getField,
  stateDigest,
  hasCurrentSharedResumeWait,
  turnEndIsOpen,
  hasCurrentSharedGuardRecoveryWait,
  decisionWaitsOnPerson,
  openPendingDecision,
  humanTurnMintAllowed,
  humanRepliedSinceGate,
  personRepliedSincePresentation,
  hookChildEnv,
  isEngineToolCall,
  isStageWorkLogCall,
  stageWorkLogged,
  isShellToolName,
  shellCommandText,
  hooksHealthDir,
  writeHookStatusFile,
  isoTimestamp,
  intentUuidForSelection,
  isTeamUnitOwnership,
  matchSubagentInflight,
  parseCheckboxes,
  readActiveDirectiveMarker,
  readSessionIntentHandoff,
  readSessionIntentUuid,
  recordHookDrop,
  recordHookTrace,
  resolveProjectDirFromHook,
  resolveWorkflowSelection,
  stageDir,
  stateFilePathForSelection,
  stopHookDir,
  STOP_HOOK_PROBE_ENV,
  turnMarkersShowConversational,
  validSessionId,
  updateCopilotStopCount,
  SESSION_INTENT_HANDOFF_TTL_MS,
  harnessDir,
  unitGateStatus,
  readAuditShardEvents,
  unitLifecycleSnapshot,
  validateUnitName,
  withAuditLock,
  writeEngineFileNoFollow,
} from "../tools/aidlc-lib.ts";
import { compareVersions } from "../tools/aidlc-channel.ts";
import { aidlcEngineCommand, runtimeHarnessName } from "../tools/aidlc-runtime-paths.ts";
import {
  foldTranscriptIntoLedger,
  writeCurrentTranscriptPath,
} from "../tools/aidlc-usage.ts";
import { questionsFileHasPendingPlanApproval } from "./aidlc-plan-approval-guard.ts";
import { pendingPersonLinesPath } from "../tools/aidlc-record-core.ts";
import { parkAnswersPlainNext } from "../tools/aidlc-state-upgrade.ts";
import { takeRefusalStop } from "../tools/aidlc-refusal-streak.ts";

const HOOK_NAME = "continue-workflow";

// The block-cap ceiling: the maximum number of consecutive no-progress blocks
// before the hook releases the session. Exposed as an env var so a fork can
// tune it. An explicit CLAUDE_CODE_STOP_HOOK_BLOCK_CAP always wins. With no
// override the default is RUN-MODE aware:
//   - autonomous Construction -> 8. An unattended run has no human to release
//     it, so the loop must run far before letting go; only a genuine hang should
//     ever hit the cap there.
//   - everything else -> 2: a gated run nobody attends (an attended one ends
//     its turn before the cap, carve-out 12, except a Codex turn that left a
//     helper running). Issue #365 itself recommends
//     CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=2 as the workaround. A healthy loop is
//     still never throttled because real progress (a `report`) changes the
//     signature and resets the counter to 1 well before 2.
// A non-numeric / non-positive override falls back to the mode default rather
// than disabling the guard — the guard must never be silently turned off.
function blockCap(stateContent: string): number {
  const raw = process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP;
  const fallback = defaultBlockCap(stateContent);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function defaultBlockCap(stateContent: string): number {
  return getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous"
    ? AUTONOMOUS_BLOCK_CAP
    : INTERACTIVE_BLOCK_CAP;
}
const AUTONOMOUS_BLOCK_CAP = 8;
const INTERACTIVE_BLOCK_CAP = 2;

// Upper bound on the `aidlc-orchestrate next` consultation. A `next` that never
// returns must not hang the hook for the whole turn (a session trap the
// block-count guard cannot see — it only counts blocks that complete). The
// engine uses the shared operational backstop to tolerate cold startup and
// contention. On timeout the spawn returns non-zero and runEngineNextDirective fails
// OPEN (allows the stop).
const ENGINE_TIMEOUT_MS = DEFAULT_SUBPROCESS_TIMEOUT_MS;
const ERROR_DIRECTIVE_FINGERPRINT_LIMIT = 32;
const STOPPED_ON_A_PROBLEM = "The last AI-DLC step stopped on a problem: ";
const KNOWN_DIRECTIVE_KINDS = new Set([
  "load-steering",
  "run-stage",
  "dispatch-subagent",
  "invoke-swarm",
  "present-gate",
  "ask",
  "print",
  "error",
  "done",
  "parked",
  "notice",
  "rehydrate",
]);

// Set when this stop is let through and ends the turn, so the chat's marked
// lines kept for the reply are shown then (run); a block never shows them, and
// neither does a stop the work carries on from by itself (`turnEnds` false).
let turnEndsHere = false;
function allowStop(turnEnds = true): number {
  turnEndsHere = turnEnds;
  return 0;
}

// A park ends the turn, except one under autonomous Construction that is not
// the person's own: an unattended run must not park itself, and Parked By is
// written only by the park a person asked for.
function parkEndsTheTurn(stateContent: string): boolean {
  return getField(stateContent, "Construction Autonomy Mode")?.trim() !== "autonomous" ||
    getField(stateContent, "Parked By")?.trim() === "person";
}

const HELPER_STILL_WORKS = "a background subagent is still in flight for this session; allowing the stop (pending-subagent carve-out)";

// The conversational carve-out lets the stop go.
function conversationEnds(projectDir: string): number {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    "the ending turn was conversational (human's last prompt answered with no workflow-engine call); allowing the stop (conversational carve-out)",
  );
  return allowStop();
}

// Block the stop and inject the pending work back into the session. The reason
// is an on-task continuation (the work still owed), NOT an override-shaped
// instruction — that phrasing is the security property (see header).
//
// Claude Code draws a blocking Stop under "Stop hook error" and a Stop
// `additionalContext` under "Stop hook feedback"; both keep the turn going,
// under `stop_hook_active` and its own cap (its changelog, 2.1.163). Carrying
// on is no error, so there the carry-on goes as feedback (carryOnShape). A
// problem keeps the block, which that label fits; so does every other tool,
// whose adapter reads the block.
type StopShape = "block" | "feedback";
function blockStop(reason: string, shape: StopShape = "block"): number {
  console.log(JSON.stringify(
    shape === "feedback"
      ? { hookSpecificOutput: { hookEventName: "Stop", additionalContext: reason } }
      : { decision: "block", reason },
  ));
  return 0;
}

// Feedback on Claude Code 2.1.163 or later, read from the version Claude Code
// stamps on every transcript entry; the block everywhere else, and wherever the
// version cannot be read, since an older Claude Code ends the turn on feedback.
const FEEDBACK_FLOOR = "2.1.163";
function carryOnShape(projectDir: string, transcriptPath: string | null): StopShape {
  try {
    if (runtimeHarnessName(projectDir) !== "claude") return "block";
    const version = claudeCodeVersion(transcriptPath);
    return version !== null && compareVersions(version, FEEDBACK_FLOOR) >= 0 ? "feedback" : "block";
  } catch {
    return "block";
  }
}

// The last version stamped in the transcript's tail: a chat resumed on another
// build gets that build's entries at its end. The tail is enough and keeps a
// long chat's transcript from being read whole at every stop.
function claudeCodeVersion(transcriptPath: string | null): string | null {
  if (!transcriptPath) return null;
  try {
    const fd = openSync(transcriptPath, "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, 65_536);
      const tail = Buffer.alloc(length);
      readSync(fd, tail, 0, length, size - length);
      const lines = tail.toString("utf-8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const stamped = /"version":"(\d+\.\d+\.\d+)"/.exec(lines[i] as string);
        if (stamped) return stamped[1] as string;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unreadable transcript names no version.
  }
  return null;
}

// --- Recursion guard: a durable no-progress counter ---------------------------
//
// We persist a tiny JSON record keyed on the workflow's PROGRESS SIGNATURE: the
// Current Stage slug, the workflow-state digest with volatile Last Updated
// metadata removed, and the pending directive identity (including steering
// token/part, run-stage wave, swarm units, and dispatched worker/repo). A `report` or
// directive transition changes one of those components — that is how we detect
// "progress was made since the last block". Audit-only appends do not manufacture
// progress. When the signature is unchanged across two blocks, workflow state
// and the pending directive did not advance, so we increment the counter; when
// it changes, the loop is healthy and we reset to 1.
//
// The file lives under the gitignored <record>/.aidlc-engine/stop-hook/ alongside
// the other transient framework state. It is keyed off the project dir, so it
// is per-workflow and survives across the rapid-fire blocks within one stuck
// turn (the blocks happen in the same project; each re-invocation re-reads it).

interface GuardRecord {
  signature: string;
  count: number; // consecutive no-progress blocks observed at this signature
}

// Under the record's engine folder: `.aidlc-engine/stop-hook/block-count.json`.
const GUARD_FILE_NAME = "stop-hook/block-count.json";
const ERROR_DIRECTIVE_FILE_NAME = "stop-hook/error-directive.json";

function guardFilePath(projectDir: string): string {
  return join(stopHookDir(projectDir), "block-count.json");
}

interface ErrorDirectiveRecord {
  fingerprints: string[];
}

function errorDirectiveFilePath(
  projectDir: string,
  intent: string | null,
  space: string,
): string {
  return join(
    stopHookDir(projectDir, intent ?? undefined, space),
    "error-directive.json",
  );
}

function claimErrorDirectiveDelivery(
  projectDir: string,
  intent: string | null,
  space: string,
  fingerprint: string,
): "deliver" | "duplicate" | "failed" {
  try {
    // Serialize read-modify-write across sessions; atomic replacement alone
    // prevents torn JSON, not one session losing another's delivered errors.
    return withAuditLock(projectDir, () => {
      const path = errorDirectiveFilePath(projectDir, intent, space);
      let fingerprints: string[] = [];
      if (existsSync(path)) {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          !("fingerprints" in parsed) ||
          !Array.isArray(parsed.fingerprints) ||
          parsed.fingerprints.length > ERROR_DIRECTIVE_FINGERPRINT_LIMIT ||
          !parsed.fingerprints.every(
            (entry: unknown) => typeof entry === "string" && /^[0-9a-f]{64}$/.test(entry),
          )
        ) {
          return "failed";
        }
        fingerprints = parsed.fingerprints;
        if (fingerprints.includes(fingerprint)) return "duplicate";
      }
      // FIFO, not LRU: repeats never refresh a delivered diagnostic. Once 32
      // newer errors evict an entry, that diagnostic may be delivered again.
      if (fingerprints.length === ERROR_DIRECTIVE_FINGERPRINT_LIMIT) fingerprints.shift();
      fingerprints.push(fingerprint);
      writeEngineFileNoFollow(
        projectDir,
        ERROR_DIRECTIVE_FILE_NAME,
        JSON.stringify({ fingerprints } satisfies ErrorDirectiveRecord),
        intent ?? undefined,
        space,
      );
      return "deliver";
    }, intent ?? undefined, space);
  } catch {
    return "failed";
  }
}

function errorDirectiveFingerprint(
  intentUuid: string | null,
  sessionId: string,
  stateContent: string,
  stage: string,
  message: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        intent_uuid: intentUuid ?? "",
        session_id: sessionId,
        // The canonical projection the no-progress signature uses, so a
        // cache-only field (Last Updated, Active Unit) is not a new state.
        state_sha256: stateDigest(stateContent),
        stage,
        message,
      }),
      "utf-8",
    )
    .digest("hex");
}

async function emitErrorDirectiveAudit(
  projectDir: string,
  intent: string | null,
  space: string,
  message: string,
  fingerprint: string,
  command: string,
): Promise<void> {
  try {
    // Lazy import mirrors aidlc-lib.ts emitError and avoids loading the audit
    // module unless the hook is delivering a new engine error diagnostic.
    const audit = await import("../tools/aidlc-audit.ts");
    audit.appendAuditEntry("ERROR_LOGGED", {
      Tool: "aidlc-orchestrate",
      Command: command,
      Error: message,
      Source: "error-directive",
      "Exit Code": "0",
      "Observed By": "aidlc-continue-workflow",
      "Error Fingerprint": fingerprint,
    }, projectDir, intent ?? undefined, space);
  } catch (error) {
    recordHookDrop(
      projectDir,
      HOOK_NAME,
      `ERROR_LOGGED emission failed for error directive: ${errorMessage(error)}`,
    );
  }
}

// The engine's own message, already worded for the person, once for the
// current workflow state.
function errorDirectiveReason(message: string): string {
  return `${STOPPED_ON_A_PROBLEM}${message}`;
}

// The Current Stage slug from the state file; returns "" when the field is
// absent. Matches `**Current Stage**:`, with or without the bold markers /
// backticks.
function currentStageSlug(stateContent: string): string {
  const stageMatch = stateContent.match(/Current Stage\*{0,2}:?\s*`?([^\n`]*)`?/);
  return (stageMatch?.[1] ?? "").trim();
}

// The current workflow position signature. It changes when workflow state or
// the pending directive advances, while ignoring unrelated audit-only traffic.
function progressSignature(stateContent: string, directive: EngineDirective): string {
  const stage = currentStageSlug(stateContent);
  // The same projection the engine binds a directive to, so "did the workflow
  // advance?" and "is the issued directive still current?" cannot disagree.
  const stateSha256 = stateDigest(stateContent);
  const directiveFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        kind: directive.kind,
        stage: directive.stage ?? "",
        unit: directive.unit ?? "",
        part: directive.part ?? null,
        parts: directive.parts ?? null,
        continue_token_sha256: directive.continueToken
          ? createHash("sha256").update(directive.continueToken, "utf-8").digest("hex")
          : "",
        rules_content_sha256: directive.rulesContent
          ? createHash("sha256")
              .update(JSON.stringify(directive.rulesContent), "utf-8")
              .digest("hex")
          : "",
        units: directive.units ?? [],
        worker: directive.worker ?? "",
        repo: directive.repo ?? "",
        wave_sha256:
          directive.wave === undefined
            ? ""
            : createHash("sha256")
                .update(JSON.stringify(directive.wave), "utf-8")
                .digest("hex"),
      }),
      "utf-8",
    )
    .digest("hex");
  return `${stage}::${stateSha256}::${directiveFingerprint}`;
}

function readGuard(projectDir: string): GuardRecord | null {
  try {
    const path = guardFilePath(projectDir);
    if (!existsSync(path)) return null;
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (
      raw !== null &&
      typeof raw === "object" &&
      "signature" in raw &&
      typeof (raw as { signature: unknown }).signature === "string" &&
      "count" in raw &&
      typeof (raw as { count: unknown }).count === "number"
    ) {
      return raw as GuardRecord;
    }
  } catch {
    // Corrupt / unreadable guard file — treat as no prior record (count 0).
  }
  return null;
}

function writeGuard(projectDir: string, record: GuardRecord): void {
  try {
    // Under the record's engine folder, through no link planted there.
    writeEngineFileNoFollow(projectDir, GUARD_FILE_NAME, JSON.stringify(record));
  } catch {
    // If we cannot persist the counter we still proceed, but the streak cannot
    // climb: every block recomputes the same count from the record on disk (no
    // record reads as 1, or 2 under stop_hook_active, see decideBlock), so a cap
    // above that count is never reached here.
  }
}

// Decide whether to block, accounting for the recursion bounds. Returns true to
// block (work is pending and we are within the no-progress budget), false to
// RELEASE (let go — the ceiling is hit, so a stuck loop cannot trap the turn).
//
// PROGRESS is authoritative. The workflow position signature (Current Stage +
// stable state digest + pending-directive fingerprint) changes when workflow state or
// the pending directive advances, so:
//   - signature CHANGED since the prior block  → progress was made; RESET the
//     streak to 1. A healthy loop that keeps advancing is never throttled, even
//     if the conductor forgets to consult the engine on every single turn.
//   - signature UNCHANGED from the prior block → no workflow or directive
//     progress; INCREMENT the streak. Audit-only appends leave it unchanged.
//     This is the genuinely-stuck case the cap bounds.
// stop_hook_active is a secondary signal used ONLY to seed the streak when
// there is no prior record yet but Claude Code already reports this stop as the
// product of a prior block (so a sequence we are joining mid-flight starts at 2,
// not 1). It NEVER overrides an observed signature change — progress always
// wins, so the counter can only climb on real no-progress and can therefore
// only ever make us release SOONER under a true hang, never trap a live loop.
// Once the streak reaches the cap we RELEASE: a stuck loop must always let go.
function decideBlock(
  projectDir: string,
  stateContent: string,
  directive: EngineDirective,
  stopHookActive: boolean,
): boolean {
  const cap = blockCap(stateContent);
  const signature = progressSignature(stateContent, directive);
  const prior = readGuard(projectDir);

  const sameSignature = prior !== null && prior.signature === signature;

  let nextCount: number;
  if (sameSignature) {
    nextCount = prior.count + 1;
  } else if (prior === null && stopHookActive) {
    // No prior record, but Claude Code flags this as a post-block stop: we are
    // joining a sequence already in flight. Seed at 2 (this is at least the
    // second block) rather than under-counting from 1.
    nextCount = 2;
  } else {
    nextCount = 1;
  }

  writeGuard(projectDir, { signature, count: nextCount });

  // RELEASE when the no-progress streak has reached the cap. This is the
  // hardest acceptance criterion: a stuck loop must always let go.
  if (nextCount >= cap) {
    return false;
  }

  return true;
}

// Reset the guard once the loop reaches `done` (or `notice`, a `parked` the hook
// allows, or the exact intent-switch boundary), so the next stuck sequence
// starts its count from scratch rather than inheriting a stale streak from an
// earlier, since-resolved hang.
function resetGuard(projectDir: string): void {
  try {
    writeEngineFileNoFollow(projectDir, GUARD_FILE_NAME, JSON.stringify({ signature: "", count: 0 }));
  } catch {
    // Non-fatal — a stale streak only ever makes us release SOONER, never trap.
  }
}

// --- Human-wait carve-out -----------------------------------------------------
//
// The block path punishes a conductor that quit mid-loop. But a conductor parked
// at an approval gate or in the Request-Changes loop has ALSO ended its turn with
// the engine still returning a pending directive - and from the engine's vantage
// it looks identical, because a stage in `awaiting-approval` ([?]) or `revising`
// ([R]) is still "in-flight", so `next` re-emits a run-stage for it
// (currentIsInFlight in aidlc-orchestrate.ts). Yet these states exist BECAUSE
// the human was engaged: [?] only because a gate is open awaiting
// approve/reject, [R] only because changes were just requested. Blocking there
// spams the forwarding-loop nudge until the cap bleeds out - confusing and
// unprofessional at an interactive gate.
//
// So when the CURRENT stage's checkbox, or the active Unit's gate in team-owned
// Unit work, is positively in one of those states, allow the stop. An open gate
// stops being a wait once the person has replied to it, by approve's own two
// checks (a reply since the last decision, and since the gate was last shown):
// the turn then owes their choice, so the cap-bounded block carries it on. A
// message that is only a command to AI-DLC, a question box closed with no
// answer, or another question answered since keeps the wait, as it keeps
// approve from recording a choice.
//
// One honest caveat on [R]: the row stays `revising` across the WHOLE rework
// window (it flips back to [?] only when the conductor reports `revised`; see
// stage-protocol.md, "Part 0: Enter the approval gate"). So [R] covers both the
// human-wait prompt ("what would you like changed?") AND the autonomous rework
// edits that follow. Allowing the stop on [R] means a conductor that quits
// mid-rework is not nudged - the same [-]-style ambiguity we accept for
// in-progress, here scoped to a window the human just opened. It is still only
// ever an allow (never blocks more), and the dominant [R] experience is the
// human-wait prompt this carve-out targets.
//
// POSITIVE-CONFIRMATION ONLY. We allow ONLY when the active Unit's gate, or a
// checkbox row for the current slug, exists AND its state is [?]/[R]. No gate or
// row, slug not found, or any other state -> return false and fall through. [-]
// in-progress is NOT carved out HERE: it is also the normal "stage work still
// owed" state, indistinguishable from a lazy mid-stage quit by checkbox alone,
// so a blanket [-] carve-out would gut the hook. (A mid-stage [-] stage with a
// genuinely pending question is handled separately and conservatively by
// isPendingQuestionStop below, which keys off the conductor's questions file
// rather than checkbox state.) Any parse error falls through too, to the
// cap-bounded block.
function isHumanWaitStop(
  projectDir: string,
  stateContent: string,
  activeStage?: string,
  activeUnit?: string,
): boolean {
  try {
    if (
      isTeamUnitOwnership(stateContent) &&
      activeStage &&
      activeUnit
    ) {
      const status = unitGateStatus(
        projectDir,
        activeStage,
        activeUnit,
        effectiveUnitGateRhythm(projectDir, stateContent),
      );
      if (status === "revising") return true;
      if (status === "awaiting-approval") return !repliedToGate(projectDir, { stage: activeStage, unit: activeUnit });
    }
    const slug = currentStageSlug(stateContent);
    if (slug.length === 0) return false;
    const row = parseCheckboxes(stateContent).find((c) => c.slug === slug);
    if (row?.state === "revising") return true;
    return row?.state === "awaiting-approval" && !repliedToGate(projectDir, { stage: slug });
  } catch {
    // Unparseable / odd content — fall through to decideBlock (never trap).
    return false;
  }
}

// The person replied to the open gate: the presence approve requires before it
// records their choice (aidlc-state.ts). A record that cannot be read is no reply.
function repliedToGate(projectDir: string, gate: { stage: string; unit?: string }): boolean {
  return humanRepliedSinceGate(projectDir) && personRepliedSincePresentation(projectDir, gate) === true;
}

// --- Tier-2: pending mid-stage question carve-out -----------------------------
//
// A clarifying question asked mid-stage leaves the stage at [-] in-progress —
// the SAME checkbox state as a conductor that lazily quit, so [-] alone cannot
// be carved out (tier 1 deliberately left it to the cap). But there IS a
// conductor-emitted artifact that disambiguates: stage-protocol.md §3 mandates a
// `<slug>-questions.md` is created (Step 1) with blank `[Answer]:` tags before
// the conductor asks, and every tag is filled before the stage proceeds (Step
// 4). So a questions file with an UNANSWERED tag means a question is genuinely
// pending — the conductor is parked on the human, exactly like a gate.
//
// Two strict gates make this safe (it can still only ever ALLOW, never block
// more):
//   1. POSITIVE-CONFIRMATION — allow only when a `<slug>-questions.md` under the
//      active directive stage's canonical dir, or the exact active-unit dir
//      carried by a Construction directive, has at least one `[Answer]:` tag
//      that is empty or underscores-only. No file, all answered, or any read
//      error → false (fall through to the cap).
//   2. AUTONOMY GUARD — under autonomous Construction a person who is there
//      still answers the questions the agent asks them (a stage question, a
//      summary confirmation, a Plan Approval), as decisionWaitsOnPerson reads a
//      logged one (#4068: the hook pushed the agent on up to the cap, and each
//      push asked the same question again). An unattended driver
//      (AIDLC_UNATTENDED=1) has nobody to answer, so there it fires only for
//      unit-major code-generation, which suppresses the autonomous swarm and
//      routes code-generation through the interactive per-unit walk, whose
//      Plan Approval is mandatory. Every other unattended path must keep
//      running, so a stray open question cannot strand the run.
// Fail-closed throughout: any error returns false; the cap-bounded block stands.

// True when the `<slug>-questions.md` under the active stage dir has an
// unanswered tag.
// An `[Answer]:` line is "unanswered" when, after the colon, only whitespace or
// underscores remain (stage-protocol.md "Error handling for invalid/missing
// answers": "blank or contains only underscores"). Standard stages use
// `<record>/<phase>/<slug>/`; a per-unit Construction directive carries its
// exact unit and uses `<record>/construction/<unit>/<slug>/`. We never
// recursively accept a question from a different unit: an old unanswered file
// must not disable enforcement for the unit currently named by the engine.
// The golden-journey driver reads the same wait through it (tests/harness/golden-journey.ts).
export function hasPendingQuestion(
  projectDir: string,
  slug: string,
  phase: string,
  unit?: string,
  planApprovalOnly = false,
): boolean {
  if (slug.length === 0 || phase.length === 0) return false;
  const normalizedPhase = phase.toLowerCase();
  const stageDirPath =
    normalizedPhase === "construction" && unit
      ? join(docsRoot(projectDir), normalizedPhase, unit, slug)
      : stageDir(projectDir, normalizedPhase, slug);
  if (!existsSync(stageDirPath)) return false;
  let files: string[];
  try {
    files = planApprovalOnly
      ? readdirSync(stageDirPath).filter((f) => f === `${slug}-questions.md`)
      : readdirSync(stageDirPath).filter((f) => f.endsWith("-questions.md"));
  } catch {
    return false;
  }
  for (const f of files) {
    let body: string;
    try {
      body = readFileSync(join(stageDirPath, f), "utf-8");
    } catch {
      continue;
    }
    if (planApprovalOnly) {
      if (questionsFileHasPendingPlanApproval(body)) return true;
    } else if (/\[Answer\]:[ \t]*_*[ \t]*$/m.test(body)) {
      // An [Answer]: tag whose value is empty or underscores-only.
      return true;
    }
  }
  return false;
}

// The tier-2 carve-out decision: the state cursor is [-] in-progress and the
// active directive stage has a pending question. An unattended autonomous run
// is excluded except when unit-major routes code-generation through its
// mandatory interactive Plan Approval.
function isPendingQuestionStop(
  projectDir: string,
  stateContent: string,
  activeStage?: string,
  unit?: string,
): boolean {
  try {
    const currentSlug = currentStageSlug(stateContent);
    const slug = activeStage?.trim() || currentSlug;
    const phase = getField(stateContent, "Lifecycle Phase") ?? "";
    const unitMajorCodeGeneration =
      slug === "code-generation" &&
      unit !== undefined &&
      phase.trim().toLowerCase() === "construction" &&
      getField(stateContent, "Construction Iteration")?.trim() === "unit-major";
    const unattendedAutonomous = !humanTurnMintAllowed() &&
      getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous";
    if (unattendedAutonomous && !unitMajorCodeGeneration) {
      return false; // nobody answers the question - keep the loop alive
    }
    if (currentSlug.length === 0 || slug.length === 0) return false;
    const teamUnitMajorDirective =
      isTeamUnitOwnership(stateContent) &&
      activeStage !== undefined &&
      unit !== undefined &&
      getField(stateContent, "Construction Iteration")?.trim() === "unit-major";
    if (!teamUnitMajorDirective) {
      const row = parseCheckboxes(stateContent).find(
        (c) => c.slug === currentSlug,
      );
      if (row?.state !== "in-progress") return false; // positive [-] only
    }
    return hasPendingQuestion(
      projectDir,
      slug,
      phase,
      unit,
      unitMajorCodeGeneration && unattendedAutonomous,
    );
  } catch {
    // Unparseable / odd content — fall through to decideBlock (never trap).
    return false;
  }
}

// A structured non-gate question is logged before it is rendered and answered
// afterward. That audit handshake is the positive human-wait signal for prompts
// that are not represented by a blank tag in `<slug>-questions.md`, such as the
// section 13 learnings question after a correction. Keep the same strict
// stage-state gate as the question-file carve-out. Which logged question waits
// on the person is decisionWaitsOnPerson's (aidlc-lib.ts), the reader `next`
// uses too: under autonomous Construction a person who is there still answers
// the questions the agent asks them (the protocol keeps failures theirs, and
// this hook's own carry-on step tells the agent to log a question and end its
// turn); an unattended driver (AIDLC_UNATTENDED=1) has nobody to answer a
// plain one, so there the loop stays alive for it.
function isPendingDecisionStop(
  projectDir: string,
  stateContent: string,
  activeStage?: string,
  activeUnit?: string,
): boolean {
  try {
    const waitsOnThePerson = (open: string | null): boolean =>
      open !== null && decisionWaitsOnPerson(stateContent, open);
    const currentSlug = currentStageSlug(stateContent);
    const teamUnitMajorDirective =
      isTeamUnitOwnership(stateContent) &&
      activeStage !== undefined &&
      activeUnit !== undefined &&
      getField(stateContent, "Construction Iteration")?.trim() === "unit-major";
    const slug = teamUnitMajorDirective
      ? (activeStage?.trim() || currentSlug)
      : currentSlug;
    if (slug.length === 0) return false;
    if (!teamUnitMajorDirective) {
      const row = parseCheckboxes(stateContent).find((c) => c.slug === slug);
      if (row?.state !== "in-progress") return false;
      // A unit-major walk, and a Unit's checkpoint (its learnings question and
      // approval), can run ahead of Current Stage and log under the active
      // stage, the same stage the questions-file carve-out reads.
      const ahead = activeStage?.trim();
      if (ahead && ahead !== slug && waitsOnThePerson(openPendingDecision(projectDir, ahead, undefined, undefined, true))) {
        return true;
      }
    }
    return waitsOnThePerson(openPendingDecision(
      projectDir,
      slug,
      teamUnitMajorDirective ? undefined : "STAGE_STARTED",
      teamUnitMajorDirective ? activeUnit : undefined,
      teamUnitMajorDirective,
    ));
  } catch {
    return false;
  }
}

// --- Tier-2b: pending in-flight compose proposal carve-out --------------------
//
// The adaptive composer's IN-FLIGHT approve/edit/reject gate is a turn-stop like
// a stage gate, but it has no [?]/[R] checkbox signal: the current stage stays [
// ]/[-], so this hook's bare-`next` probe sees the pending run-stage and would
// block the turn - shoving the conductor back into stage execution mid-compose
// and abandoning the gate. POSITIVE-CONFIRMATION: the engine published its
// compose step as the open question (composeGateOpen, the one reader), which a
// `next` naming another step or the approval's recompose closes. Under
// autonomous Construction a person who is there answers the gate too (they
// asked for the reshape); only an unattended driver (AIDLC_UNATTENDED=1) has
// nobody to answer it, so there an open question must not strand the run.
// Fail-closed: any read error falls through to the cap-bounded block.
// Front/report composes are unaffected (cold start has no state file; the hook
// allows before this).
function isPendingComposeStop(projectDir: string, stateContent: string): boolean {
  try {
    if (!humanTurnMintAllowed() && getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous") {
      return false; // nobody answers the gate - keep the loop alive
    }
    return composeGateOpen(projectDir);
  } catch {
    return false;
  }
}

// --- Tier-2c: pending in-flight background subagent carve-out ----------------
//
// A background Agent/Task dispatch legitimately ends the conductor's turn
// while the worker remains in flight. The stage stays pending, so the bare
// `next` probe would otherwise inject a forwarding-loop nudge before the
// background result arrives. POSITIVE-CONFIRMATION: the dispatch hook adds one
// session-scoped ledger entry only for an accepted `run_in_background: true`
// call, or for a launch its PostToolUse response confirms as "async_launched",
// and SubagentStop removes one entry for that same session. Under autonomous
// Construction a person who is there sees the helper's completion resume the
// agent, as in a gated run; only an unattended driver (AIDLC_UNATTENDED=1)
// keeps the loop alive past the wait.
//
// STALENESS BOUND. A crashed session or missing SubagentStop can strand an
// entry. The shared ledger helper prunes stale entries under the workspace lock
// and matches only the current payload session. Malformed or foreign-session
// evidence fails closed and falls through to the cap-bounded block.
function isPendingSubagentStop(
  projectDir: string,
  stateContent: string,
  sessionId: unknown,
): boolean {
  try {
    if (!humanTurnMintAllowed() && getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous") {
      return false; // nobody waits with the helper - keep the loop alive
    }
    const match = matchSubagentInflight(projectDir, sessionId);
    if (match.malformed) {
      recordHookDrop(
        projectDir,
        HOOK_NAME,
        "background-subagent in-flight ledger is malformed; refusing the pending-subagent carve-out",
      );
      return false;
    }
    if (match.staleRemoved > 0) {
      recordHookTrace(
        projectDir,
        HOOK_NAME,
        `pruned ${match.staleRemoved} orphaned background-subagent in-flight ${match.staleRemoved === 1 ? "entry" : "entries"} before evaluating the pending-subagent carve-out`,
      );
    }
    return match.active;
  } catch {
    return false;
  }
}

// --- Tier-3: conversational-turn carve-out (issue #365 broader reading) -------
//
// Issue #365's literal fix is `park` (the conductor explicitly pauses the run).
// But the reported pain is broader: during an ACTIVE workflow a human who just
// wants to CHAT (ask a question, discuss a decision, course-correct) should
// not be nudged back into the forwarding loop at all. Park does not cover that
// (it is not automatic). This carve-out does: when the turn that is ending was
// CONVERSATIONAL (the most recent genuine human prompt was answered with NO
// workflow-engine engagement, i.e. the conductor ran neither aidlc-orchestrate
// nor aidlc-state since that prompt) we ALLOW the stop.
//
// The signal is the harness transcript where there is one. Claude and Codex both
// deliver a `transcript_path` on the Stop payload (Claude JSONL; Codex
// date-sharded rollout JSONL); Kiro IDE, Kiro CLI and opencode deliver none, so
// isConversationalStop reads the `.aidlc-engine/human-turn` vs `engine-touch`
// marker mtimes there instead (turnMarkersShowConversational), and on Copilot
// the session's active-directive marker (consumeCopilotConversation).
//
// Two strict gates make this safe (its `conversational` can still only ever
// ALLOW, never block more), mirroring isPendingQuestionStop:
//   1. POSITIVE-CONFIRMATION: allow only on evidence we could read that shows a
//      genuine human prompt answered with zero engine calls. Missing or
//      unreadable evidence, no human prompt found, or any engine call in the
//      responding turn (one a validated terminal result settles excepted)
//      reads as not conversational (fall through to the cap-bounded block).
//   2. AUTONOMY GUARD: never fires under autonomous Construction with an
//      unattended driver (AIDLC_UNATTENDED=1). There the loop must keep running
//      unattended; there is no human chatting to release.
// Fail-closed throughout: any error reads as not conversational and the
// cap-bounded block stands.

// The line continuationReason() writes ("AI-DLC is carrying on with <stage>."
// or "AI-DLC is carrying on.").
const CARRYING_ON = "AI-DLC is carrying on";
const STAGE_SLUG = /^[a-z0-9][a-z0-9-]*$/;

// Codex 0.160 stores a Stop reason as a user message of its own,
// <hook_prompt hook_run_id="stop:...">REASON</hook_prompt>. That wrapper around
// the whole message is Codex's own mark that a Stop hook sent it; nothing inside
// it is read. Any other user message is the person's, whatever its words.
const CODEX_STOP_HOOK_PROMPT = /^<hook_prompt hook_run_id="stop:[^"\n]*">(?:(?!<\/?hook_prompt\b)[\s\S])*<\/hook_prompt>$/;

// What the ending turn shows, from one reading of its evidence.
interface TurnReading {
  // The person's last prompt was answered with no workflow-engine call.
  conversational: boolean;
  // Codex only: since the person's last prompt the turn handed a helper work
  // (spawn_agent, followup_task) and, after the last such call, neither waited
  // for it (wait_agent) nor heard back from it (an agent_message item). Codex
  // starts no turn when a helper finishes, so nothing would pick the work up:
  // neither the conversational nor the attended-run carve-out lets that stop
  // end (#3977).
  helperLeftRunning: boolean;
}
const NOTHING_READ: TurnReading = { conversational: false, helperLeftRunning: false };

// Codex's collaboration calls, by name: the two that hand a helper work, and
// the wait (`wait` before Codex named it `wait_agent`). A same-named tool from
// another namespace (a person's own MCP server) is not one of them.
const CODEX_HELPER_HANDOFF = new Set(["spawn_agent", "followup_task"]);
const CODEX_HELPER_WAIT = new Set(["wait_agent", "wait"]);
const CODEX_COLLABORATION_NAMESPACE = "collaboration";

// Read the transcript and classify the ending turn. Supports both delivered
// formats; `conversational` is true ONLY with positive evidence. `format`
// distinguishes Claude's message-shaped JSONL from Codex's {type,payload}
// rollout. Fail-closed on every miss.
function transcriptIsConversational(transcriptPath: string, format: "claude" | "codex", projectDir: string): TurnReading {
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, "utf-8");
  } catch {
    return NOTHING_READ; // unreadable transcript: fall through to the cap
  }
  const lines = raw.split("\n");
  // Keep tool calls separate, including calls in the same assistant message.
  // A terminal result for one call must never erase another call's engagement.
  type Turn = {
    role: "user" | "assistant";
    engineCall: boolean;
    humanPrompt: boolean;
    // A stage-work `log answer|review|link` call (isStageWorkLogCall): engaged
    // only once its own result proves it recorded and the logger marked it as
    // the stage's work (stageWorkLogged).
    stageWorkLog?: boolean;
    call?: { id: string | null; name: string; input: unknown };
    result?: { id: string | null; output: unknown; failed: boolean };
    // Codex: work handed to a helper, a wait for one, or a helper's message.
    helper?: "handoff" | "wait" | "answer";
  };
  const turns: Turn[] = [];
  const engineCallIds = new Set<string>();
  const callId = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value : null;
  const recordCall = (id: unknown, name: string, input: unknown): void => {
    const engineCall = isEngineToolCall(name, input);
    const stageWorkLog = isStageWorkLogCall(name, input);
    const normalizedId = callId(id);
    if ((engineCall || stageWorkLog) && normalizedId !== null) engineCallIds.add(normalizedId);
    turns.push({
      role: "assistant",
      engineCall,
      humanPrompt: false,
      ...(stageWorkLog ? { stageWorkLog } : {}),
      // All IDs participate in duplicate detection; only engine inputs are
      // needed for result validation.
      call: { id: normalizedId, name, input: engineCall ? input : undefined },
    });
  };
  const recordResult = (id: unknown, output: unknown, failed: unknown): void => {
    const normalizedId = callId(id);
    turns.push({
      role: "assistant",
      engineCall: false,
      humanPrompt: false,
      result: {
        id: normalizedId,
        // Do not retain large Read/Task outputs or results preceding their call.
        output: normalizedId !== null && engineCallIds.has(normalizedId) ? output : undefined,
        failed: failed !== undefined && failed !== false,
      },
    });
  };
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o === null || typeof o !== "object") continue;
    const entry = o as Record<string, unknown>;
    if (format === "claude") {
      // Claude JSONL: {type:"user"|"assistant", message:{role, content}}.
      const type = entry.type;
      // What the person typed while the agent worked has no user row of its
      // own: Claude Code keeps it as a queued attachment.
      if (claudeQueuedMessageOrigin(entry) === "person") {
        turns.push({ role: "user", engineCall: false, humanPrompt: true });
        continue;
      }
      const message = entry.message as Record<string, unknown> | undefined;
      if (!message) continue;
      const role = message.role;
      const content = message.content;
      if (type === "user" && role === "user") {
        // SKIP synthetic / non-human user turns. Claude Code records several
        // things as `type:"user"` that are NOT the human talking:
        //   - `isMeta: true` entries: the Stop hook's OWN injected block-feedback
        //     ("Stop hook feedback: ...") and command-message wrappers. Counting
        //     these as a human prompt would let the hook's own nudge masquerade
        //     as the human, so an engine-engaged turn could be misread as chat.
        //   - tool_result arrays: a tool's output, not a prompt.
        // Both must be excluded so "the most recent genuine human prompt" is the
        // human, not the harness.
        if (entry.isMeta === true) continue;
        const isToolResult =
          Array.isArray(content) &&
          content.some((x) => (x as Record<string, unknown>)?.type === "tool_result");
        if (isToolResult) {
          for (const block of content) {
            const result = block as Record<string, unknown>;
            if (result?.type === "tool_result") {
              recordResult(result.tool_use_id, result.content, result.is_error);
            }
          }
          continue; // a tool_result is not a human prompt
        }
        const isHuman =
          typeof content === "string" ||
          (Array.isArray(content) &&
            content.some((x) => (x as Record<string, unknown>)?.type === "text"));
        if (isHuman) turns.push({ role: "user", engineCall: false, humanPrompt: true });
      } else if (type === "assistant" && role === "assistant" && Array.isArray(content)) {
        let hasToolCall = false;
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b?.type === "tool_use") {
            recordCall(b.id, String(b.name ?? ""), b.input);
            hasToolCall = true;
          }
        }
        if (!hasToolCall) {
          turns.push({ role: "assistant", engineCall: false, humanPrompt: false });
        }
      }
    } else {
      // Codex rollout JSONL: {type:"response_item", payload:{type, role, content,
      // name, ...}}. function_call entries carry the tool name/arguments.
      const payload = entry.payload as Record<string, unknown> | undefined;
      if (entry.type !== "response_item" || !payload) continue;
      const ptype = payload.type;
      if (ptype === "message" && payload.role === "user") {
        // input_text blocks are the human prompt; tool output rides function_call_output.
        const content = payload.content;
        // A Stop hook's reason that Codex put back on a re-prompt carries
        // Codex's own wrapper (CODEX_STOP_HOOK_PROMPT); it is not the person.
        const asText =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .map((x) => {
                    const b = x as Record<string, unknown>;
                    return b?.type === "input_text" || b?.type === "text" ? String(b.text ?? "") : "";
                  })
                  .join("")
              : "";
        if (CODEX_STOP_HOOK_PROMPT.test(asText.trim())) continue;
        const isHuman =
          typeof content === "string" ||
          (Array.isArray(content) &&
            content.some((x) => {
              const t = (x as Record<string, unknown>)?.type;
              return t === "input_text" || t === "text";
            }));
        if (isHuman) turns.push({ role: "user", engineCall: false, humanPrompt: true });
      } else if (ptype === "message" && payload.role === "assistant") {
        turns.push({ role: "assistant", engineCall: false, humanPrompt: false });
      } else if (ptype === "function_call" || ptype === "local_shell_call") {
        const name = String(payload.name ?? (ptype === "local_shell_call" ? "Shell" : ""));
        const args = payload.arguments ?? payload.action ?? {};
        // function_call arguments are a JSON string on Codex; parse leniently.
        let parsedArgs: Record<string, unknown> = {};
        if (typeof args === "string") {
          try {
            const j = JSON.parse(args);
            parsedArgs = j !== null && typeof j === "object" ? (j as Record<string, unknown>) : { command: args };
          } catch {
            parsedArgs = { command: args };
          }
        } else if (args !== null && typeof args === "object") {
          parsedArgs = args as Record<string, unknown>;
        }
        // Normalise the command field so isEngineToolCall sees the full command
        // text (Codex may key it `command`, key it `cmd` as exec_command does,
        // or carry it as the raw arguments string). Routing it ALL through
        // isEngineToolCall keeps the read-only exemption (--status etc.)
        // consistent across both transcript formats, rather than a loose regex
        // that would re-flag a read-only query.
        if (typeof parsedArgs.command !== "string") {
          parsedArgs = {
            ...parsedArgs,
            command: shellCommandText(parsedArgs) ?? (typeof args === "string" ? args : JSON.stringify(args)),
          };
        }
        recordCall(payload.call_id, isShellToolName(name) ? "Bash" : name, parsedArgs);
        if (payload.namespace === undefined || payload.namespace === CODEX_COLLABORATION_NAMESPACE) {
          if (CODEX_HELPER_HANDOFF.has(name)) turns[turns.length - 1].helper = "handoff";
          else if (CODEX_HELPER_WAIT.has(name)) turns[turns.length - 1].helper = "wait";
        }
      } else if (ptype === "function_call_output") {
        recordResult(payload.call_id, payload.output, payload.is_error);
      } else if (ptype === "agent_message") {
        turns.push({ role: "assistant", engineCall: false, humanPrompt: false, helper: "answer" });
      }
    }
  }

  let lastHumanIdx = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].humanPrompt) {
      lastHumanIdx = i;
      break;
    }
  }
  if (lastHumanIdx === -1) return NOTHING_READ; // no human prompt found: cannot confirm chat

  let helperLeftRunning = false;
  for (let i = lastHumanIdx + 1; i < turns.length; i++) {
    const helper = turns[i].helper;
    if (helper === "handoff") helperLeftRunning = true;
    else if (helper !== undefined) helperLeftRunning = false;
  }

  // Correlate across the entire transcript so reused IDs are never accepted as
  // proof. The matching result must follow its call in the current human turn.
  const callsById = new Map<string, number[]>();
  const resultsById = new Map<string, number[]>();
  for (let i = 0; i < turns.length; i++) {
    const call = turns[i].call;
    if (call?.id) {
      const indices = callsById.get(call.id) ?? [];
      indices.push(i);
      callsById.set(call.id, indices);
    }
    const result = turns[i].result;
    if (result?.id) {
      const indices = resultsById.get(result.id) ?? [];
      indices.push(i);
      resultsById.set(result.id, indices);
    }
  }

  // A config modifier can start a workflow or dispatch a terminal utility.
  // Only that call's validated terminal result can resolve the ambiguity;
  // every other engine call after the human prompt still requires continuation.
  for (let i = lastHumanIdx + 1; i < turns.length; i++) {
    const turn = turns[i];
    const call = turn.call;
    // The stage's work recorded through `aidlc log` is engagement, but only on
    // its own result's proof that it recorded: a refused call (one that tells
    // the agent to end its turn among them) leaves the turn as it was.
    if (turn.stageWorkLog && call?.id && callsById.get(call.id)?.length === 1) {
      const results = resultsById.get(call.id);
      if (results?.length === 1 && results[0] > i) {
        const result = turns[results[0]].result;
        if (result && !result.failed && stageWorkLogged(result.output, projectDir)) return { conversational: false, helperLeftRunning };
      }
    }
    if (!turn.engineCall) continue;
    if (call?.id && callsById.get(call.id)?.length === 1) {
      const results = resultsById.get(call.id);
      if (results?.length === 1 && results[0] > i) {
        const result = turns[results[0]].result;
        if (
          result && !result.failed &&
          !isEngineToolCall(call.name, call.input, result.output, projectDir)
        ) {
          continue;
        }
      }
    }
    return { conversational: false, helperLeftRunning };
  }
  return { conversational: true, helperLeftRunning };
}

// The tier-3 carve-out decision: not an unattended autonomous Construction run,
// and the ending turn is positively confirmed conversational by whichever
// evidence the harness offers.
//
// THREE READINGS OF ONE PREDICATE. The question is identical in all - "was the
// human's most recent prompt answered with zero workflow-engine calls?" — only
// the evidence differs:
//
//   - TRANSCRIPT (Claude, Codex): the Stop payload carries `transcript_path`, so
//     the turn history is read directly and classified per tool call. Highest
//     fidelity; preferred whenever available.
//   - MARKER mtimes (Kiro IDE, Kiro CLI, opencode): these harnesses deliver NO
//     transcript and expose no turn history to a hook at all, so the same
//     predicate is reconstructed from two files the framework already writes on
//     the relevant seams - `.aidlc-engine/human-turn` (the UserPromptSubmit mint) and
//     `.aidlc-engine/engine-touch` (every advancing aidlc-orchestrate invocation,
//     and a `log answer|review|link` the logger counts as stage work). A
//     human turn NEWER than the last engine advance is the marker spelling of
//     "answered with zero engine calls".
//   - COPILOT: the session's active-directive marker keeps the same two facts as
//     sequence numbers (consumeCopilotConversation).
//
// Without the marker path tier 3 would be inert on every transcript-free harness
// and the low interactive cap the only net: exactly one spurious forwarding-loop
// nudge per conversational detour, on the very interaction AI-DLC wants to
// encourage (a human interrogating the process mid-stage).
//
// POSITIVE-CONFIRMATION AND FAIL-CLOSED on every path: a missing/unreadable
// transcript, a missing/unreadable marker, no human prompt found, or any engine
// engagement in the responding turn (a call a validated terminal result settles
// excepted) all return false and fall through to the cap-bounded block. An
// autonomous Construction run is read the same way: a person who writes mid-run
// is present (the hook's own continuation is a host turn, which never moves the
// human-turn marker), and every turn of an unattended run touches the engine, so
// the predicate never releases one. An unattended driver (AIDLC_UNATTENDED=1)
// has nobody present and its prompts read as a person's, so under autonomy it
// keeps the guard. Its `conversational` can only ever ALLOW a stop; its
// `helperLeftRunning` (Codex) only withholds this allow and the attended-run one.
function isConversationalStop(
  projectDir: string,
  stateContent: string,
  transcriptPath: string | null,
  format: "claude" | "codex",
  copilotSession = "",
): TurnReading {
  try {
    // An unattended driver (AIDLC_UNATTENDED=1) has nobody present, and a prompt
    // it submits reads as a person's: under autonomous Construction the loop
    // stays alive there.
    if (!humanTurnMintAllowed() && getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous") {
      return NOTHING_READ;
    }
    if (copilotSession) {
      return { conversational: consumeCopilotConversation(projectDir, stateContent, copilotSession), helperLeftRunning: false };
    }
    if (transcriptPath === null || transcriptPath.length === 0) {
      // No transcript delivered — fall back to the marker mtimes.
      return { conversational: turnMarkersShowConversational(projectDir), helperLeftRunning: false };
    }
    return transcriptIsConversational(transcriptPath, format, projectDir);
  } catch {
    // Unparseable / odd content: fall through to decideBlock (never trap).
    return NOTHING_READ;
  }
}

// --- Compose the engine -------------------------------------------------------
//
interface EngineDirective {
  kind: string;
  stage?: string;
  message?: string;
  unit?: string;
  continueToken?: string;
  part?: number;
  parts?: number;
  units?: string[];
  worker?: string;
  repo?: string;
  wave?: unknown;
  retained?: boolean;
  // Copilot only: the retained report committed a mid-workflow transition.
  committed?: boolean;
  // Copilot only: the retained run-stage's Unit has since recorded its work.
  finishedUnit?: string;
  rulesContent?: Array<{ path: string; text: string }>;
  // The step offers the choice between continuing automatically and reviewing
  // each checkpoint, which no choice on record has settled yet.
  offerAutonomy?: boolean;
  // A guard-recovery ask whose ways on are the agent's own work: no question
  // for the person.
  agent_work?: boolean;
}

// Run `aidlc-orchestrate.ts next` and return the parsed directive fields the
// hook needs, or null
// if the engine could not be consulted (spawn failure, non-zero exit, or
// unparseable stdout). A null directive fails OPEN — the caller allows the stop —
// because we will not trap a turn on the engine's behalf when we cannot read a
// directive. We pass --project-dir explicitly so the engine resolves the same
// workspace regardless of the spawned process's cwd.
function runEngineNextDirective(
  projectDir: string,
  sessionId: string,
): EngineDirective | null {
  const enginePath = join(projectDir, harnessDir(), "tools", "aidlc-orchestrate.ts");
  if (!existsSync(enginePath)) return null;
  // The spawn MUST be time-bounded. Without a timeout a hung `next` (an engine
  // that never returns) would hang this hook for the whole turn — a session
  // trap by a path the block-count guard cannot see. On timeout spawnSync
  // returns with a non-zero/absent exitCode (and sets `proc.error`), which the
  // null-return below treats as "engine could not be consulted" → fail OPEN
  // (allow the stop). Mirrors aidlc-run-sensors.ts's bounded spawn.
  //
  // STOP_HOOK_PROBE_ENV MARKS THIS SPAWN AS THE HOOK'S OWN PROBE, so the engine
  // writes nothing for it: markEngineTouch() is a no-op when it sees this env
  // var (aidlc-lib.ts), so the probe never moves the `.aidlc-engine/engine-touch`
  // mark the conversational reading compares with the person's last turn.
  // Native installs ship no Bun: the binary carries the runtime and runs this
  // hook in-process, so a bare "bun" child is an ENOENT that throws before the
  // null-means-fail-open branch below and leaves the stop unenforced. Route
  // through the dispatcher helper, which names the compiled executable when
  // there is one and Bun's own absolute path otherwise.
  const proc = Bun.spawnSync({
    cmd: aidlcEngineCommand(
      "orchestrate",
      ["next", "--project-dir", projectDir],
      enginePath,
    ),
    stdout: "pipe",
    stderr: "pipe",
    timeout: ENGINE_TIMEOUT_MS,
    env: hookChildEnv(projectDir, sessionId, {
      [STOP_HOOK_PROBE_ENV]: "1",
    }),
  });
  if (proc.exitCode !== 0) return null;
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  if (stdout.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "kind" in parsed &&
      typeof (parsed as { kind: unknown }).kind === "string"
    ) {
      const kind = (parsed as { kind: string }).kind;
      const stage =
        "stage" in parsed && typeof (parsed as { stage?: unknown }).stage === "string"
          ? (parsed as { stage: string }).stage.trim()
          : "";
      const message =
        "message" in parsed && typeof parsed.message === "string"
          ? boundDirectiveMessage(parsed.message)
          : undefined;
      const unit =
        "unit" in parsed && typeof (parsed as { unit?: unknown }).unit === "string"
          ? (parsed as { unit: string }).unit.trim()
          : "";
      // The 8-character receipt of the current rules part (the field is
      // `receipt` on the wire).
      const continueToken =
        "receipt" in parsed &&
          typeof (parsed as { receipt?: unknown }).receipt === "string"
          ? (parsed as { receipt: string }).receipt.trim()
          : "";
      const part =
        "part" in parsed &&
        typeof (parsed as { part?: unknown }).part === "number" &&
        Number.isInteger((parsed as { part: number }).part)
          ? (parsed as { part: number }).part
          : undefined;
      const parts =
        "parts" in parsed &&
        typeof (parsed as { parts?: unknown }).parts === "number" &&
        Number.isInteger((parsed as { parts: number }).parts)
          ? (parsed as { parts: number }).parts
          : undefined;
      const rawUnits = "units" in parsed ? (parsed as { units?: unknown }).units : undefined;
      const units =
        Array.isArray(rawUnits) && rawUnits.every((entry) => typeof entry === "string")
          ? rawUnits.map((entry) => entry.trim()).filter((entry) => entry.length > 0)
          : undefined;
      const worker =
        "worker" in parsed && typeof (parsed as { worker?: unknown }).worker === "string"
          ? (parsed as { worker: string }).worker.trim()
          : "";
      const repo =
        "repo" in parsed && typeof (parsed as { repo?: unknown }).repo === "string"
          ? (parsed as { repo: string }).repo.trim()
          : "";
      const wave = "wave" in parsed ? (parsed as { wave?: unknown }).wave : undefined;
      const rawRulesContent =
        "rules_content" in parsed
          ? (parsed as { rules_content?: unknown }).rules_content
          : undefined;
      const rulesContent =
        Array.isArray(rawRulesContent) &&
          rawRulesContent.every(
            (entry) =>
              entry !== null &&
              typeof entry === "object" &&
              "path" in entry &&
              typeof (entry as { path?: unknown }).path === "string" &&
              "text" in entry &&
              typeof (entry as { text?: unknown }).text === "string",
          )
          ? rawRulesContent as Array<{ path: string; text: string }>
          : undefined;
      const policy = "construction_policy" in parsed
        ? (parsed as { construction_policy?: unknown }).construction_policy
        : undefined;
      // The run-stage carries the offer in its policy; a rules part leading to
      // it carries the same fact as a flat flag.
      const offerAutonomy = (policy !== null && typeof policy === "object" &&
        (policy as { offer_autonomy?: unknown }).offer_autonomy === true) ||
        ("offer_autonomy" in parsed && (parsed as { offer_autonomy?: unknown }).offer_autonomy === true);
      const agentWork = "agent_work" in parsed && (parsed as { agent_work?: unknown }).agent_work === true;
      return {
        kind,
        ...(stage.length > 0 ? { stage } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(unit.length > 0 ? { unit } : {}),
        ...(continueToken.length > 0 ? { continueToken } : {}),
        ...(part !== undefined ? { part } : {}),
        ...(parts !== undefined ? { parts } : {}),
        ...(units ? { units } : {}),
        ...(worker.length > 0 ? { worker } : {}),
        ...(repo.length > 0 ? { repo } : {}),
        ...(wave !== undefined ? { wave } : {}),
        ...(rulesContent ? { rulesContent } : {}),
        ...(offerAutonomy ? { offerAutonomy } : {}),
        ...(agentWork ? { agent_work: true } : {}),
      };
    }
  } catch {
    // Unparseable directive — fail open.
  }
  return null;
}

// Copilot keeps the run-stage it delivered until the next coordination command,
// and `unit complete` or `unit skip` changes nothing that record watches. The
// Unit it names is done once its completion or skip for that stage is recorded
// in the current attempt; then the agent's next move is a fresh `next`, not
// that step again. Both are read from one audit snapshot against the state this
// Stop already read; any unreadable shard keeps the retained step.
function retainedUnitWorkRecorded(
  projectDir: string,
  stateContent: string,
  retained: { kind: string; stage?: string; unit?: string } | undefined,
): string | undefined {
  if (retained?.kind !== "run-stage" || !retained.stage || !retained.unit) return undefined;
  if (validateUnitName(retained.unit) !== null) return undefined;
  try {
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(projectDir, undefined, undefined, unreadable);
    if (unreadable.length > 0) return undefined;
    const ledger = unitLifecycleSnapshot(projectDir, retained.stage, rows, stateContent);
    return ledger.receipts.has(retained.unit) || ledger.skipped.has(retained.unit)
      ? retained.unit
      : undefined;
  } catch {
    return undefined;
  }
}

// Build the line injected when blocking: where the work carries on, in one
// plain line, the same on every tool. Claude Code shows it to the person
// ("Stop hook feedback: ...", or "Stop hook error: ..." before 2.1.163), so
// it names the stage the way status does and carries no command, slug,
// receipt or note to the agent. The agent's steps for it live in every
// conductor SKILL ("When AI-DLC carries on by itself") and the session-start
// context: record a question it just asked, park for a person who asked to
// stop, continue with the rules receipt it holds, finish a stage it holds and
// run the `report` built from that run-stage (its stage, and its Unit in
// team-owned Unit work), or run one fresh `next`. A plain `next` from part two
// restarts the rules at part one, which is always complete, so the line needs
// no receipt. Deliberately a continuation of sanctioned work, never an
// instruction to do something new or out-of-band (the security property).
function continuationReason(kind: string, stage: string, committedTo?: string, unit?: string): string {
  // A recorded result that moved the work on names the step it moved to
  // (none under unit-major Construction, where Current Stage does not name it).
  if (kind === "rehydrate" && committedTo !== undefined) return carryingOnLine(committedTo);
  // A finished Unit's step, or evidence that is missing or stale: a fresh
  // `next` decides where the work goes, so the line names no stage.
  if (kind === "rehydrate") return carryingOnLine("");
  return carryingOnLine(stage, unit);
}

// "AI-DLC is carrying on with Code Generation for alpha." The marker is a
// writable file: only a valid Unit name reaches the line.
function carryingOnLine(stage: string, unit?: string): string {
  const name = stageName(stage);
  if (name === null) return `${CARRYING_ON}.`;
  const forUnit = unit && validateUnitName(unit) === null ? ` for ${unit}` : "";
  return `${CARRYING_ON} with ${name}${forUnit}.`;
}

// A stage as the person knows it: a shipped stage by its name, a plugin's by
// the slug they type (the rule stageLabel in aidlc-validity.ts follows). A
// slug of any other shape is not named, and a name is one short line or the
// slug.
function stageName(slug: string): string | null {
  if (!STAGE_SLUG.test(slug)) return null;
  try {
    const node = findStageBySlug(slug);
    if (node !== undefined && node.plugin === undefined && /^[^\r\n]{1,80}$/.test(node.name)) return node.name;
  } catch {
    // An unreadable stage graph still names the stage by its slug.
  }
  return slug;
}

// --- Main ---------------------------------------------------------------------

export async function run(input: string): Promise<number> {
  turnEndsHere = false;
  const projectDir = resolveProjectDirFromHook(import.meta.url);
  let payloadSession: unknown;
  try {
    payloadSession = (JSON.parse(input) as { session_id?: unknown }).session_id;
  } catch {
    // Missing/malformed payload: resolve without a payload session.
  }
  // A conversation that has not joined the selected workflow is not held to it at Stop.
  const workflow = enterHookWorkflow(projectDir, payloadSession);
  try {
    if (hookStandsOutside(workflow)) return allowStop();
    // The guard group just ended this turn on the same refusal over and over
    // (`continue: false`, aidlc-refusal-streak.ts): the person decides what
    // comes next, so the stop is never carried on, in any run mode (#1344).
    if (takeRefusalStop(projectDir, payloadSession)) return allowStop();
    return await stop(input, projectDir);
  } finally {
    workflow.restore();
    if (turnEndsHere) await showKeptLines(projectDir, payloadSession);
  }
}

// On a stop it lets through, the chat's marked lines kept for the reply
// (markedLinesMessage), as a `systemMessage` Claude Code draws when the turn
// ends without carrying it on. It prints nothing else, so that line is the
// stop's whole output. A chat with no waiting-lines record loads nothing more.
async function showKeptLines(projectDir: string, session: unknown): Promise<void> {
  try {
    const chat = typeof session === "string" ? validSessionId(session) : null;
    const record = chat ? pendingPersonLinesPath(projectDir, chat) : "";
    if (!record || !existsSync(record)) return;
    const { markedLinesMessage } = await import("../tools/aidlc-plan-approval-ask.ts");
    const line = markedLinesMessage(projectDir, session, { reply: true });
    if (line === null) return;
    recordHookTrace(projectDir, HOOK_NAME, "showed the chat's kept lines for the reply on a stop that ends the turn");
    process.stdout.write(line);
  } catch {
    // The lines wait for the next box or stop.
  }
}

async function stop(input: string, projectDir: string): Promise<number> {
let earlySessionId = "";
let earlyRawSessionId: unknown;
try {
  const early = JSON.parse(input) as { session_id?: unknown };
  earlyRawSessionId = early.session_id;
  if (typeof early.session_id === "string") {
    earlySessionId = validSessionId(early.session_id) ?? "";
  }
} catch {
  /* malformed input remains fail-open */
}

// Write a health heartbeat (mirrors the other hooks' .aidlc-engine/hooks-health beat).
try {
  const healthDir = hooksHealthDir(projectDir);
  writeHookStatusFile(healthDir, "continue-workflow.last", isoTimestamp());
} catch {
  // Heartbeat failure is non-fatal — never let it affect the stop decision.
}

// Mirror the SubagentStop hook's stdin idiom: a TTY means no Claude Code JSON
// is coming (test/debug contexts) — allow the stop rather than block on a
// terminal read.
if (process.stdin.isTTY) return allowStop();

// No-op outside AIDLC: if there is no workflow state file under the project dir,
// there is nothing to enforce - allow the stop.
const selection = resolveWorkflowSelection(projectDir, {
  sessionId: earlySessionId || undefined,
});
const statePath = stateFilePathForSelection(projectDir, selection);
if (!existsSync(statePath)) return allowStop();

let stateContent: string;
try {
  stateContent = readFileSync(statePath, "utf-8");
} catch (e) {
  // Unreadable state — fail open (never trap) and record the drop.
  recordHookDrop(projectDir, HOOK_NAME, errorMessage(e));
  return allowStop();
}

// Parse the Stop-hook input. Garbage / empty stdin must NOT crash and must NOT
// trap the turn (the counter still bounds any block). We read `stop_hook_active`
// (the recursion bound) and `transcript_path` (the conversational carve-out,
// tier 3). Claude and Codex both deliver `transcript_path`; Kiro and opencode
// deliver neither, so transcriptPath stays null there and the carve-out reads
// the turn-shape markers instead (see isConversationalStop).
let stopHookActive = false;
let transcriptPath: string | null = null;
// The conversation id Claude Code stamps on Stop input - used to key the
// session-scoped `<sessionId>.transcript` pointer written below. "" when absent
// (a TTY/empty invocation or a host that omits it); writeCurrentTranscriptPath
// still writes the unscoped `current.transcript` fallback in that case.
let sessionId = earlySessionId;
let rawSessionId = earlyRawSessionId;
// Transcript format: Codex's rollout JSONL lives under a `.../sessions/<date>/
// rollout-*.jsonl` path and uses a {type,payload} shape; Claude's is message-
// shaped JSONL. Default to Claude; switch to Codex when the path looks like a
// Codex rollout. (Both readers fail-closed, so a misclassification can only ever
// return false and fall through to the cap, never a false allow.)
let transcriptFormat: "claude" | "codex" = "claude";
try {
  const raw: unknown = JSON.parse(input);
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if ("stop_hook_active" in obj) stopHookActive = obj.stop_hook_active === true;
    if ("session_id" in obj) rawSessionId = obj.session_id;
    if (typeof obj.session_id === "string") {
      sessionId = validSessionId(obj.session_id) ?? "";
    }
    if (typeof obj.transcript_path === "string" && obj.transcript_path.length > 0) {
      transcriptPath = obj.transcript_path;
      if (/[/\\]rollout-[^/\\]*\.jsonl$/.test(transcriptPath)) transcriptFormat = "codex";
    }
  }
} catch {
  // Malformed JSON (or empty): proceed with stopHookActive=false and no
  // transcript. The engine read below still governs whether work is pending; the
  // counter still bounds any block. We never crash on bad input.
}

// Usage bookkeeping - persist the live transcript path and fold its new turns
// into the durable usage ledger under the current stage. This is THE turn-end
// producer of usage-ledger.json alongside the per-tool Pre/PostToolUse fold:
// without it the statusline cost segment lags the final turn, so it runs before
// any early allow below (an intent handoff ends the turn there too). Both calls are
// cheap (the fold advances per-file cursors, so only new turns are read) and
// BOTH are fully guarded - a usage failure must NEVER break or delay the Stop
// hook, so any throw is swallowed here rather than propagated. Only Claude
// transcripts are folded (the reader is Claude-format-specific); a Codex rollout
// path is left alone. currentStage is the active directive's stage, else the
// Current Stage slug the rest of this hook reads; null when absent so byStage
// isn't polluted.
if (transcriptPath && transcriptFormat === "claude") {
  try {
    writeCurrentTranscriptPath(projectDir, sessionId, transcriptPath);
    // The active directive's stage first: under unit-major Current Stage stays
    // on the block's first stage while a later stage runs for a Unit.
    const currentStage = readActiveDirectiveMarker(projectDir, stateContent)?.stage ??
      (currentStageSlug(stateContent) || null);
    // The turn is ending, so every file's last message-id group is complete and
    // must be counted now (PostToolUse holds it back; Stop closes it).
    foldTranscriptIntoLedger(
      projectDir,
      transcriptPath,
      currentStage,
      "flush-all",
      { sessionId },
    );
  } catch {
    // best-effort - usage never breaks the hook
  }
}

// A switch to another intent or space moves this session to another intent
// before the turn ends. The step that moved it (the utility for a switch, the
// PostToolUse hook after a create) writes an exact per-session receipt for that
// transition. Allow only a switch's receipt, when it is fresh and the session
// now owns the destination intent. New work created beside other work carries
// on into its first stage in this chat, so its receipt is spent here and the
// turn goes on like any other. The shared cursor is intentionally not evidence
// here: another session may move it before this Stop event.
if (sessionId) {
  const handoff = readSessionIntentHandoff(projectDir, sessionId);
  if (handoff) {
    const now = Date.now();
    const fresh =
      handoff.issuedAtMs <= now &&
      now - handoff.issuedAtMs <= SESSION_INTENT_HANDOFF_TTL_MS;
    // A record with no registry row is named by space and record instead of
    // a UUID: the session selects exactly that record and carries no stamp, or
    // the stamp of the row the record has gained since (a repair elsewhere).
    const record = parseRecordIntentKey(handoff.toIntentUuid);
    const recordEntry = record
      ? listIntents(projectDir, record.space).find((entry) => entry.dirName === record.dirName)
      : undefined;
    const target = record
      ? recordEntry ? { space: record.space, dirName: record.dirName } : null
      : findIntentByUuid(projectDir, handoff.toIntentUuid);
    const stamp = readSessionIntentUuid(projectDir, sessionId);
    const stampMatches = record
      ? stamp === null || (!!recordEntry?.uuid && stamp === recordEntry.uuid)
      : stamp === handoff.toIntentUuid;
    const exactBoundary =
      handoff.via === "switch" &&
      fresh &&
      stampMatches &&
      target !== null &&
      selection.space === target.space &&
      selection.intent === target.dirName;
    if (exactBoundary) {
      clearSessionIntentHandoff(projectDir, sessionId);
      resetGuard(projectDir);
      recordHookTrace(
        projectDir,
        HOOK_NAME,
        "allowing stop at the exact intent switch boundary",
      );
      return allowStop();
    }
    if (!fresh || handoff.via !== "switch") clearSessionIntentHandoff(projectDir, sessionId);
  }
}

// Consult the engine for the next move. A null directive (engine unavailable /
// unparseable) fails open — allow the stop.
const copilotSession = process.env.AIDLC_COPILOT_SESSION_ID === sessionId ? sessionId : "";
const copilotEvidence = copilotSession ? copilotStopEvidence(projectDir, stateContent, copilotSession) : null;
if (copilotEvidence?.status === "contended") {
  recordHookDrop(projectDir, HOOK_NAME, "active-directive lock contended while reading Copilot Stop evidence; allowing stop");
  return allowStop();
}
if (copilotEvidence?.status === "foreign" || copilotEvidence?.status === "resume") return allowStop();
// The engine's last word ended the turn on purpose: a question for the person
// or a print the agent stops after. Its own `next`, like Copilot's retained
// step, would hand back the work in progress.
if (turnEndIsOpen(projectDir)) {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    "the engine's last step ended the turn; allowing the stop before the next probe",
  );
  return allowStop();
}
// The ending turn's shape, read once off Copilot (below, before the engine).
let earlyTurn: TurnReading | null = null;
if (!copilotSession) {
  let resumeWaiting = false;
  let recoveryWaiting = false;
  try {
    // Under autonomous Construction the person who asked to resume is there
    // to choose; an unattended driver has nobody to.
    resumeWaiting = !(
      !humanTurnMintAllowed() &&
      getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous"
    ) && hasCurrentSharedResumeWait(projectDir);
    recoveryWaiting = hasCurrentSharedGuardRecoveryWait(projectDir);
  } catch (error) {
    recordHookDrop(
      projectDir,
      HOOK_NAME,
      `active-directive evidence unavailable while reading shared human wait: ${errorMessage(error)}; allowing stop`,
    );
    return allowStop();
  }
  if (resumeWaiting) {
    recordHookTrace(
      projectDir,
      HOOK_NAME,
      "active resume choice is waiting on the human; allowing the stop before the shared next probe",
    );
    return allowStop();
  }
  if (recoveryWaiting) {
    recordHookTrace(
      projectDir,
      HOOK_NAME,
      "active guard-recovery question is waiting on the human; allowing the stop before the shared next probe",
    );
    return allowStop();
  }
  // A turn end the record already settles asks the engine nothing: its `next`
  // starts many git processes at a team's project. Both readings are of facts
  // on record and fail closed, so with no evidence the engine is asked. Work
  // parked where it stands by a park that ends the turn would be answered by
  // the park (parkAnswersPlainNext, the engine's own rule, which counts a Unit
  // stamp it cannot read as none, as the engine does); a read that throws asks
  // the engine. At a conversational turn end two things wait for a later stop:
  // a problem the engine would report, said at the next turn end that asks it,
  // and a line kept for the reply while a helper of this chat still works.
  let parkedHere = false;
  try {
    parkedHere = parkEndsTheTurn(stateContent) && parkAnswersPlainNext(projectDir, stateContent);
  } catch {
    // Unread: the engine is asked.
  }
  if (parkedHere) {
    resetGuard(projectDir);
    return allowStop();
  }
  // A conversational ending turn ends here, unless it is a Codex turn that left
  // its helper running (the turn's own reading, helperLeftRunning). A helper of
  // this chat on the in-flight ledger (isPendingSubagentStop) carries the work
  // on when it answers, so a line kept for the reply waits for it.
  earlyTurn = isConversationalStop(projectDir, stateContent, transcriptPath, transcriptFormat);
  if (earlyTurn.conversational && !earlyTurn.helperLeftRunning) {
    if (isPendingSubagentStop(projectDir, stateContent, rawSessionId)) {
      recordHookTrace(projectDir, HOOK_NAME, HELPER_STILL_WORKS);
      return allowStop(false);
    }
    return conversationEnds(projectDir);
  }
}
const retainedDirective = copilotEvidence?.status === "directive" ? copilotEvidence.directive : undefined;
const finishedUnit = retainedUnitWorkRecorded(projectDir, stateContent, retainedDirective);
const directive: EngineDirective | null = copilotEvidence
  ? retainedDirective && finishedUnit === undefined
    ? { ...retainedDirective, retained: true }
    : finishedUnit !== undefined
      ? { kind: "rehydrate", retained: true, stage: retainedDirective?.stage, finishedUnit }
      : { kind: "rehydrate", retained: true,
          ...(copilotEvidence.status === "recovery" && copilotEvidence.committed ? { committed: true } : {}) }
  : runEngineNextDirective(projectDir, sessionId);
if (directive === null) {
  recordHookDrop(projectDir, HOOK_NAME, "engine next returned no parseable directive; allowing stop");
  return allowStop();
}
const kind = directive.kind;
const activeMarker = readActiveDirectiveMarker(projectDir, stateContent);
const activeStage = directive.stage ?? activeMarker?.stage;
const activeUnit =
  directive.unit ??
  (
    activeMarker && activeMarker.stage === activeStage
      ? activeMarker.unit
      : undefined
  );

// `done` → the workflow is complete; allow the turn to end and clear the guard
// so a future stuck sequence starts fresh.
if (kind === "done") {
  resetGuard(projectDir);
  return allowStop();
}

if (kind === "notice") {
  resetGuard(projectDir);
  return allowStop();
}

// `parked` -> the workflow was intentionally parked mid-flow (issue #367); a
// human resumes it later with /aidlc --resume. This is the SUPPORTED
// multi-session exit: allow the turn to end and clear the guard exactly like
// `done`, so the conductor parks at a clean inter-stage boundary instead of
// rubber-stamping the remaining stages to force a `done`. Terminal allow only
// (never a new block), so it can never trap a session.
//
// AUTONOMY GUARD: an unattended autonomous Construction run (`Construction
// Autonomy Mode: autonomous`) MUST keep moving and never self-park. There is no
// human to resume it later, so a park would strand the swarm/Bolt run waiting
// on someone who was told they weren't needed. When autonomous, decline the
// parked allow and fall through to the cap-bounded block below (the loop stays
// alive; a genuine hang still releases via the no-progress cap). This mirrors
// isPendingQuestionStop's autonomy guard for consistency across every carve-out
// in this hook. A park a person asked for ("Approve, but let's stop for today")
// is not a self-park: `Parked By: person` is written only by that attended
// park, since the state tool refuses every other park under autonomy, so it
// ends the turn like any park (#1411).
if (kind === "parked") {
  if (!parkEndsTheTurn(stateContent)) {
    recordHookTrace(
      projectDir,
      HOOK_NAME,
      "parked directive seen under autonomous Construction; declining the parked allow (an unattended run must not self-park), falling through to the cap-bounded block",
    );
  } else {
    resetGuard(projectDir);
    return allowStop();
  }
}

// `ask` → the engine is explicitly waiting for human input (for example,
// freeform scope routing or a paused Unit). Allow the turn to end so the user
// can respond, rather than re-feeding the loop. A recovery ask whose ways on
// are the agent's own work (`agent_work`) is no question for the person: it is
// pending work like a run-stage, and the cap-bounded block below hands it back.
if (kind === "ask" && directive.agent_work !== true) {
  return allowStop();
}

// `error` is a diagnostic, not pending workflow work. Deliver its exact bounded
// message once for this intent/session/state/stage tuple, record it best-effort,
// then release every identical repeat. Persistence is the safety boundary: if
// the hook cannot read or store the delivered-fingerprint set it fails open
// rather than risking an unbounded diagnostic loop.
if (kind === "error") {
  const message = directive.message;
  if (message === undefined || message.length === 0) {
    recordHookDrop(
      projectDir,
      HOOK_NAME,
      "error directive carried no message; allowing stop",
    );
    return allowStop();
  }
  const stage = activeStage ?? currentStageSlug(stateContent);
  let intentUuid: string | null;
  try {
    intentUuid = intentUuidForSelection(projectDir, selection);
  } catch (error) {
    recordHookDrop(
      projectDir,
      HOOK_NAME,
      `error directive intent resolution failed: ${errorMessage(error)}; allowing stop`,
    );
    return allowStop();
  }
  const fingerprint = errorDirectiveFingerprint(
    intentUuid,
    sessionId,
    stateContent,
    stage,
    message,
  );
  const delivery = claimErrorDirectiveDelivery(
    projectDir,
    selection.intent,
    selection.space,
    fingerprint,
  );
  if (delivery === "failed") {
    recordHookDrop(
      projectDir,
      HOOK_NAME,
      "error-directive fingerprint persistence failed; allowing stop",
    );
    return allowStop();
  }
  if (delivery === "duplicate") {
    recordHookTrace(
      projectDir,
      HOOK_NAME,
      `error directive ${fingerprint} was already delivered; allowing stop`,
    );
    return allowStop();
  }
  await emitErrorDirectiveAudit(
    projectDir,
    selection.intent,
    selection.space,
    message,
    fingerprint,
    // Copilot's evidence is the conductor's own retained result, not a probe.
    directive.retained ? "retained Copilot directive" : "next (stop-hook probe)",
  );
  return blockStop(errorDirectiveReason(message));
}

// Future or malformed directive kinds have no safe continuation semantics.
// Treat the 11 public DirectiveKind values plus this hook's internal recovery
// sentinel as the complete allow/block vocabulary; everything else fails open.
if (!KNOWN_DIRECTIVE_KINDS.has(kind)) {
  recordHookDrop(
    projectDir,
    HOOK_NAME,
    `unknown engine directive kind "${kind}"; allowing stop`,
  );
  return allowStop();
}

// Human-wait carve-out: the engine returns a pending directive, but the current
// stage (or, in team-owned Unit work, the active Unit's gate) is positively at
// [?] awaiting-approval or [R] revising - the conductor is parked on the human
// (an approval gate or the Request-Changes loop). Allow the stop instead of
// spamming the forwarding-loop nudge. Positive-confirmation only and fail-closed
// (see isHumanWaitStop): any other state, no gate or checkbox row, or a parse
// error falls through to the cap-bounded block below.
// An own-work recovery ask (finish the revision the [R] stage is in) is the
// agent's work, not a wait on the person: it goes to the block below. So is an
// open gate the person has replied to: their choice is owed.
if (directive.agent_work !== true && isHumanWaitStop(projectDir, stateContent, activeStage, activeUnit)) {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    `current stage ${currentStageSlug(stateContent)} is awaiting approval or being revised; allowing the stop (human-wait carve-out)`,
  );
  return allowStop();
}

// Pending-question carve-out (tier 2): the current [-] cursor (or, in team-owned
// unit-major work, the active directive's Unit) has an unanswered question for
// the active directive stage, so the conductor is parked on the human's answer.
// The active stage can be later than Current Stage during the unit-major walk.
// Strictly gated and fail-closed (see isPendingQuestionStop).
if (isPendingQuestionStop(projectDir, stateContent, activeStage, activeUnit)) {
  const pendingStage = activeStage ?? currentStageSlug(stateContent);
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    `active stage ${pendingStage} has an unanswered question; allowing the stop (pending-question carve-out)`,
  );
  return allowStop();
}

// Logged-question carve-out: a DECISION_RECORDED for the current [-] stage has
// no later row that answers it (nextOpenDecision). Copilot's numbered-prose questions end
// the turn without a native picker, so this signal keeps the Stop hook from
// injecting a continuation that the model could mistake for the answer.
if (isPendingDecisionStop(projectDir, stateContent, activeStage, activeUnit)) {
  const teamPending =
    isTeamUnitOwnership(stateContent) &&
    activeStage !== undefined &&
    activeUnit !== undefined &&
    getField(stateContent, "Construction Iteration")?.trim() === "unit-major";
  const pendingStage = teamPending
    ? (activeStage ?? currentStageSlug(stateContent))
    : currentStageSlug(stateContent);
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    teamPending
      ? `active stage ${pendingStage} has an unanswered logged decision; allowing the stop (pending-decision carve-out)`
      : `current stage ${pendingStage} has an unanswered logged decision; allowing the stop (pending-decision carve-out)`,
  );
  return allowStop();
}

// Autonomy-question carve-out: the step still offers the choice between
// continuing automatically and reviewing each checkpoint, so no choice is on
// record (a recorded one stops the offer). The protocol asks it without logging
// a question (only set-autonomy records the answer), so on a host that asks in
// numbered prose nothing else shows the turn is waiting on the person.
// Positive-confirmation only: the probed step itself carries the offer, on the
// run-stage or on any rules part leading to it (the probe restarts at part 1).
// A rules part says the offer is open, not that the agent got to the step that
// asks: its own active-directive marker does (the probe never overwrites it). A
// marker at the run-stage means it did; a marker at a rules part, or none, is a
// delivery still under way, so a quit after part k is pending work.
const reachedTheStep = kind === "run-stage" ||
  (kind === "load-steering" && activeMarker?.kind === "run-stage" && activeMarker.stage === directive.stage);
if (reachedTheStep && directive.offerAutonomy === true) {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    "the step offers the Construction autonomy choice and none is on record; allowing the stop (autonomy-question carve-out)",
  );
  return allowStop();
}

// Pending-compose carve-out (tier 2b): an in-flight compose proposal is
// awaiting the human's approve/edit/reject (the engine's open compose question)
// and no unattended driver runs autonomous Construction - the conductor is
// parked on the human exactly like a stage gate, so allow the turn to end
// instead of nudging it back into stage execution mid-compose.
// Positive-confirmation only, autonomy-guarded, fail-closed (see
// isPendingComposeStop).
if (isPendingComposeStop(projectDir, stateContent)) {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    "an in-flight compose proposal is waiting for the human's answer; allowing the stop (pending-compose carve-out)",
  );
  return allowStop();
}

// Pending-background-subagent carve-out (tier 2c): a background Agent/Task is
// still running, so the conductor is correctly parked until its result arrives.
// Positive-confirmation only (a matching ledger entry), session-isolated,
// guarded for an unattended driver, freshness-bounded, and fail-closed (see
// isPendingSubagentStop).
if (isPendingSubagentStop(projectDir, stateContent, rawSessionId)) {
  recordHookTrace(projectDir, HOOK_NAME, HELPER_STILL_WORKS);
  // The helper's result carries the work on, so a line kept for the reply waits.
  return allowStop(false);
}

// Conversational carve-out (tier 3, issue #365 broader reading): the ending turn
// answered the human's most recent prompt with NO workflow-engine engagement, so
// the human was just chatting mid-workflow, allow the stop instead of nudging
// them back into the loop. Three evidence sources for one predicate: the harness
// transcript where it is delivered (Claude / Codex), the
// `.aidlc-engine/human-turn` vs `.aidlc-engine/engine-touch` mtime comparison
// where it is not (Kiro IDE, Kiro CLI, opencode), and Copilot's session record
// (consumeCopilotConversation). Strictly gated and fail-closed (see
// isConversationalStop): no evidence, no human prompt, an engine call in the
// responding turn that no validated terminal result settles, or any read error
// falls through to the cap-bounded block below, so a conductor that engaged the
// workflow and then quit mid-loop is still nudged, under autonomous Construction
// too (every turn of an unattended run touches the engine; a person who writes
// mid-run is present and is let go). A Codex turn that left a helper running
// (TurnReading) is let go by neither this nor the attended-run carve-out: the
// cap-bounded block below carries it on. Off Copilot the turn was read before
// the engine was asked, and a conversational one ended there; Copilot's own
// reading is here, after its retained step was read.
const endingTurn = earlyTurn ?? isConversationalStop(projectDir, stateContent, transcriptPath, transcriptFormat, copilotSession);
if (endingTurn.conversational && !endingTurn.helperLeftRunning) return conversationEnds(projectDir);

// Attended, gated run (carve-out 12): nothing above says the agent waits, and
// the person's next message carries the work on, so the turn ends here.
if (
  !endingTurn.helperLeftRunning &&
  humanTurnMintAllowed() &&
  getField(stateContent, "Construction Autonomy Mode")?.trim() !== "autonomous"
) {
  recordHookTrace(
    projectDir,
    HOOK_NAME,
    "an attended run with nothing on record waiting on the person; allowing the stop (attended-run carve-out)",
  );
  return allowStop();
}

// A known directive is PENDING (run-stage / dispatch-subagent / invoke-swarm /
// present-gate / print / rehydrate) where the work carries on by itself.
// Decide whether to block, honouring the recursion bounds. When the bounds say
// release, LET GO: a stuck loop must never trap the session.
let markerCount: { shouldBlock: boolean; count: number } | null = null;
if (copilotSession && copilotEvidence &&
    (copilotEvidence.status === "directive" || copilotEvidence.status === "recovery")) {
  try {
    markerCount = updateCopilotStopCount(
        projectDir,
        stateContent,
        copilotSession,
        [kind, activeStage ?? "", activeUnit ?? "", directive.part ?? "", directive.parts ?? "", copilotEvidence.tokenSha256, copilotEvidence.stateSha256, copilotEvidence.resumeStatus, copilotEvidence.resumeAction, copilotEvidence.ownerSession, copilotEvidence.ownerEpoch].join("|"),
        stopHookActive,
        blockCap(stateContent),
      );
  } catch (error) {
    if (!(error instanceof ActiveDirectiveLockContendedError)) throw error;
    recordHookDrop(projectDir, HOOK_NAME, "active-directive lock contended while updating Copilot Stop count; allowing stop");
    return allowStop();
  }
}
const shouldBlock = copilotSession
  ? markerCount?.shouldBlock ?? false
  : decideBlock(projectDir, stateContent, directive, stopHookActive);
if (!shouldBlock) {
  // The guard working as designed, not a failure. An autonomous run has no
  // person to stop it, so there the release is a stall doctor reports.
  const release = `recursion guard released the stop (no-progress block cap ${blockCap(stateContent)} reached; stop_hook_active=${stopHookActive})`;
  if (getField(stateContent, "Construction Autonomy Mode")?.trim() === "autonomous") {
    recordHookDrop(projectDir, HOOK_NAME, release);
  } else {
    recordHookTrace(projectDir, HOOK_NAME, release);
  }
  return allowStop();
}

// Within budget — block the stop and re-feed the pending work (as feedback on
// Claude Code 2.1.163 or later, which draws no error for it).
return blockStop(continuationReason(
  kind,
  activeStage ?? currentStageSlug(stateContent),
  // Under unit-major Construction, Current Stage stays on the block's first
  // stage while the walk moves through (stage, Unit) beats, so it does not
  // name the next step there: leave the stage out.
  directive.committed
    ? getField(stateContent, "Construction Iteration")?.trim() === "unit-major" &&
        getField(stateContent, "Lifecycle Phase")?.trim().toUpperCase() === "CONSTRUCTION"
      ? ""
      : currentStageSlug(stateContent)
    : undefined,
  activeUnit,
), carryOnShape(projectDir, transcriptPath));
}

if (import.meta.main) {
  process.exit(await run(await Bun.stdin.text()));
}
