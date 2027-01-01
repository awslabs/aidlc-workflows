// PreToolUse hook: deterministic enforcement of code-generation's
// plan-before-generation ordering (stage file Step 2-4).
//
// The stage prose says generation never begins before the human answers
// "Approve Plan": the conductor writes code-generation-plan.md, presents the
// Plan Approval question through code-generation-questions.md, and only an
// explicit approval authorizes the developer-agent dispatch. A field report
// showed prose losing that contest: a conductor generated the code first and
// backfilled the plan beside code-summary.md, making the plan an output
// instead of the input. The stage-completion artifact guard cannot catch
// this - it fires at completion time, when the backfilled plan already
// exists. Per the framework layering (determinism belongs in tools and
// hooks, knowledge in agents, judgement with humans), this hook is the
// ordering's deterministic twin.
//
// This is one of the framework's flow-altering hooks. Its contract is the
// harness-native PreToolUse block: print a reason to stderr and exit 2 to
// refuse the tool call, exit 0 to allow. The refusal is scoped tightly to
// code-generation, and to the three doors to the person's code: the
// developer-agent dispatch, a file-tool or shell write to a path inside the
// project outside AI-DLC's own folders, and a shell command whose writes cannot
// be seen. All three wait until the same approval evidence is current.
// AI-DLC's own bookkeeping never meets this guard: a write whose every target is
// a stage's record output under aidlc/spaces (not the engine's own files there)
// passes, and so does a direct, unwrapped invocation of the installed engine,
// whose verbs the engine judges itself (a Code Generation completion waits for
// its plan in `report`, codeGenerationCompletionWaits, and in `unit complete`,
// codeGenerationCompletionPlanWaits).
// Where no tool of the engine's owns the call, a condition stays here
// (engineCommandAdmitted): a recorded switch that turns a check off, four config
// settings that can take a check away, and a release fetched or applied, pass
// once a person has asked; a jump waits for the person's move (the jump `next`
// names back to a stage the person just added excepted): the restart
// they picked at the recovery question, or one they asked for, unless the
// engine's last step was superseded (a `jump execute`, or the `jump reopen` it
// printed, to the stage the agent's own settled `next --stage` claimed on this
// state excepted) or is its Code Generation recovery question and the jump is
// one it offers or not the choice the person just picked there. While the
// person is editing the plan files themselves, those files are theirs
// (personIsEditingPlanFile). Three kinds of files pass too: the composer's grid
// proposal, a person's answer text and a person's request file, which the
// engine reads and nothing else.
//
// How the hook decides: the active directive is the approval authority. A
// directive with `unit` selects construction/<unit>/code-generation; a
// zero-Unit directive selects construction/code-generation. Step 4 dispatches
// carry that choice explicitly as `AIDLC-UNIT: <unit>` or
// `AIDLC-STAGE: code-generation`, plus the exact `AIDLC-TESTING-CONTRACT`
// marker, except where the developer's start hands it the plan
// (briefHandedAtStart): there a start naming no target is for the step's one
// target. The selected target must have a non-empty plan and test instructions,
// a structured contract matching current memory/scope/strategy/type, an
// explicit "Approve Plan" answer, and a matching approval fingerprint over
// those exact bytes. Missing, conflicting, unknown, stale, and
// post-approval-modified evidence blocks instead of guessing.
//
// Where nothing is built at Code Generation, what the person asks for runs on
// their turn, with a row naming their message and words: a Unit's build whose
// Code Generation is approved, and the lead's project while its Units wait on
// the teams (the wait `next` recorded with the board, leadWaitsOnTeams). The
// agent's own change there waits for their word, refused in one sentence of
// theirs that names no step.
//
// Fail-open outside code-generation: a missing state file, no code-generation
// stage (active directive or Current Stage) and no explicit plan dispatch,
// malformed stdin, a read-only tool, or a non-developer subagent target allows
// the call. Once a code-generation generation path is identified, missing or
// ambiguous target evidence blocks, and so does any throw while the authority is
// evaluated (an unreadable state file included). The deterministic off-switch
// AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1 disables enforcement (the documented
// escape hatch for false-positive storms, mirroring the reviewer-scope guard's
// off-switch) but is not silent: while a workflow exists it appends one
// GUARD_DISABLED audit row per streak of disabled calls. Every genuine block
// emits a PLAN_APPROVAL_BLOCKED audit event so the run's record shows when the
// ordering bit; audit failures never change the decision.

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { appendAuditEntryUnlocked } from "../tools/aidlc-audit.ts";
import { keepWritesBeforePick, keepWritesDuringWork, workBeforeCodeGeneration } from "../tools/aidlc-before-pick.ts";
import { openPlanQuestion } from "../tools/aidlc-question-store.ts";
import { CONFIG_SECTIONS } from "../tools/aidlc-command.ts";
import { commandPath, readActiveExecutable } from "../tools/aidlc-install-paths.ts";
import {
  type EngineInvocation,
  guardOperationMatchesRemedy,
  parseGuardRestartContinuationCommand,
  renderEngineInvocation,
  sameGuardOperation,
} from "../tools/aidlc-guard-operation.ts";
import {
  hookOutsideGate,
  enterHookWorkflow,
  acquireAuditLock,
  type ActiveDirectiveMarker,
  assertNoSymlinkInChainOrThrow,
  type AuditShardEvent,
  auditBlockField,
  auditFilePath,
  beforeDelimiter,
  type ClaudeCodeHookInput,
  composerProposalPath,
  docsRoot,
  ENGINE_TEXT_DIRS,
  REQUEST_TEXT_DIRS,
  errorMessage,
  fenceSwitchSentence,
  findStageBySlug,
  freshReviewReceipts,
  getField,
  GUARD_RECOVERY_ASK_TYPE,
  loadScopeMapping,
  loadStageGraph,
  nextLineFlags,
  normalizeStageName,
  parseCheckboxes,
  parseLiteralShellInvocation,
  parseStateStageSuffixes,
  PLAN_APPROVAL_ASK_TYPE,
  guardStandAsideSpeaks,
  guardStoodAsideLine,
  harnessDir,
  normalizeDriveLetter,
  recordGuardStoodAside,
  hooksHealthDir,
  writeHookStatusFile,
  isClaudeCodeHookInput,
  isoTimestamp,
  isTeamUnitOwnership,
  CEREMONY_ENV,
  mainCheckoutChangeAllowed,
  mainCheckoutChangeRefusal,
  mainCheckoutPathKey,
  memoryStrictHoldsGuardPolicy,
  personAskedSinceGate,
  plansNamePath,
  readActiveDirectiveMarker,
  readApplicableTeamUnitScopeStamp,
  readAuditShardEvents,
  readIssuedDirectiveMarker,
  spacesRoot,
  unitMajorConstructionStageSlugs,
  activeDirectiveOutOfDateReason,
  recordHookDrop,
  releaseAuditLock,
  resolveBoltDag,
  runStateContent,
  resolveProjectFlag,
  resolveProjectDirFromHook,
  jumpClaimSha256,
  nextStageClaimSha256,
  nextStageInvocation,
  type NextStageUnits,
  selectedRecordIsFinished,
  stateDigest,
  stateFilePath,
  stateFilePathForSelection,
  owedJumpBack,
  worktreesDir,
  writeGuardAgentContext,
  writeGuardStoodAside,
  ActiveDirectiveLockFolderHeldError,
  activeDirectiveLockHeldAfterStepLine,
  activeDirectiveLockHeldNote,
  addPendingPersonLines,
  markPersonLineHeardThisTurn,
  personLineHeardThisTurn,
  takeActiveDirectiveReleaseHeld,
  recordGuardBlockedRow,
  unitCompletedReceipts,
  validateLiveUnitScope,
  validSessionId,
  GUARD_REFUSAL_STREAK_CAP,
  guardAttemptState,
  recordGuardRefusal,
  type GuardLifecycleState,
} from "../tools/aidlc-lib.ts";
import {
  LOCK_FOLDER_HELD_GUARD_STEP_KEY,
  LOCK_FOLDER_HELD_SAID_KEY,
  lockFolderHeldGoesOnStep,
} from "../tools/aidlc-lock-line.ts";
import {
  mainCheckoutChangeStep,
  personTurnStands,
  proveMessage,
  recordStandingTurnRow,
  requestMessageStep,
  standingPersonTurn,
} from "../tools/aidlc-message-store.ts";
import { insideProject, mappedRepoTarget } from "../tools/aidlc-workspace-repos.ts";
import type { planApprovalAskState } from "../tools/aidlc-plan-approval-ask.ts";
import { aidlcDispatcherInvocation, aidlcToolInvocation, bunLaunchOptionWords, quoteCommandArgument, runtimeHarnessName, singleOrSyncUploadLinked } from "../tools/aidlc-runtime-paths.ts";
import { claimedCheckoutReopens } from "../tools/aidlc-unit-landing.ts";
import { RECORDABLE_PROJECT_BYPASSES } from "../tools/aidlc-settings.ts";
import {
  AS_ITS_OWN_COMMAND,
  beginCodeGeneration,
  beginCodeGenerationBatch,
  codeGenerationExecutionAllowed,
  type CodeGenerationIssuance,
  codeGenerationIssuance,
  codeGenerationPlanApprovalFence,
  codeGenerationRecordDir,
  codeGenerationRulesArrivingReason,
  codeGenerationStepOnRecord,
  type CodeGenerationTarget,
  evaluateCodeGenerationApproval,
  parkedByThePerson,
  parkedWhereItStands,
  planReviewAppendix,
  briefHandedAtStart,
  handedBriefTarget,
  promptStageMarkers,
  promptTestingContractMarkers,
  promptUnitMarkers,
  setAsideBuildUnderOff,
  stepNextCommand,
  WORKER_BRIEF_SECTIONS,
} from "../tools/aidlc-testing-posture.ts";
import {
  certainMoves,
  codexPatchMode,
  escapesOperator,
  exportsExecutableResolution,
  RG_SHORT_VALUE_OPTIONS,
  RG_VALUE_OPTIONS,
  shellDirectoryRoots,
  shellPatchPaths,
} from "./review-freeze-command.ts";
import { refuseRuntimeIntegrityViolation } from "./runtime-integrity.ts";
import { unaskedSystemInstall } from "./system-install.ts";

export { questionsFileHasPendingPlanApproval } from "../tools/aidlc-testing-posture.ts";

const HOOK_NAME = "plan-approval-guard";

const GUARDED_STAGE = "code-generation";
const GUARDED_AGENT = "aidlc-developer-agent";
const STAGE_TARGET = "stage-level";
// Shells and evaluators that run text the lexer does not read: what such a
// command writes is not visible, so it keeps the build's verdict.
const SHELL_INTERPRETERS = new Set([
  ".", "bash", "busybox", "cmd", "dash", "eval", "exec", "fish", "ksh", "powershell", "pwsh", "sh", "source", "zsh",
]);
// Language runtimes given a program on the command line (`bun -e`, `python -c`)
// are evaluators of text the lexer does not read either; a script file or a
// heredoc is a program the person can see.
const INLINE_CODE_RUNTIMES = new Set(["bun", "deno", "node", "perl", "php", "python", "python2", "python3", "ruby"]);
const INLINE_CODE_FLAGS = new Set(["-c", "-e", "-E", "-p", "-r", "--eval", "--print", "eval"]);
// AI-DLC's command named in a dynamic command, where a variable or
// substitution may hide its invocation: a tools script (`aidlc.ts`,
// `aidlc-<route>.ts`) or the launcher with its extension (`aidlc.exe`,
// `.cmd`, `.ps1`, which a Windows path the POSIX reading drops the backslashes
// of still shows) anywhere, or the bare launcher run by a substitution, which
// the lexer does not read. The bare launcher as a command word is the literal
// check's in mutationIntent, and a variable run as a command is
// runsHiddenCommand's; a bare `aidlc` anywhere else is the record folder
// (`R=aidlc`, `ls aidlc`, `aidlc/spaces`), not that command.
const ENGINE_WORD =
  /(?:(?:^|[\s;|&()<>'"`=:/\\])aidlc(?:(?:-[A-Za-z0-9._-]+)?\.ts|\.exe|\.cmd|\.ps1)|(?:\$\(|`)\s*aidlc)(?=$|[\s;|&()<>'"`])/i;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SAFE_READ_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "TodoRead",
  "TaskOutput",
  "AskUserQuestion",
  "fs_read",
  "file_search",
  "grep_search",
  "thinking",
]);
const READ_ONLY_SHELL_COMMANDS = new Set([
  "[",
  "basename",
  "cat",
  "cmp",
  "cut",
  "diff",
  "dirname",
  "echo",
  "file",
  "grep",
  "head",
  "ls",
  "more",
  "printf",
  "pwd",
  "readlink",
  "realpath",
  "rg",
  "sort",
  "stat",
  "tail",
  "test",
  "tr",
  "type",
  "uniq",
  "wc",
  "where",
  "which",
]);
const TRACKED_SHELL_MUTATORS = new Set([
  "cp",
  "dd",
  "install",
  "mv",
  "perl",
  "rm",
  "sed",
  "tee",
  "touch",
  "truncate",
  "unlink",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "branch",
  "diff",
  "grep",
  "log",
  "ls-files",
  "rev-parse",
  "show",
  "status",
]);
// PowerShell cmdlets that read and never write, whatever their parameters.
// Out-File, Set-Content, Add-Content and Tee-Object write files and are not
// here. They count only where the command is PowerShell (see ShellDialect).
const READ_ONLY_POWERSHELL_CMDLETS = new Set([
  "convertfrom-json",
  "format-custom",
  "format-hex",
  "format-list",
  "format-table",
  "format-wide",
  "get-childitem",
  "get-content",
  "get-item",
  "measure-object",
  "out-null",
  "out-string",
  "resolve-path",
  "select-object",
  "select-string",
  "test-path",
  "write-output",
]);
const POWERSHELL_SET_LOCATION = new Set(["chdir", "set-location", "sl"]);

// The subagent-dispatch tool names across harness payload shapes. Claude Code
// delivers Task; the adapters translate their native dispatch tools (Kiro's
// subagent stages, opencode's task, Codex's spawn_agent) into this shape.
const DISPATCH_TOOLS = new Set(["Task", "Agent"]);
// A gate transition moves the state past the issued directive; `next`
// re-issues it. Both fence decisions name that remedy.
// The engine's Plan Approval question is the active directive.
const PLAN_APPROVAL_ASK_OPEN = "the engine is asking the person to approve the plan";
// No build step is the current one: none was handed out, it is another stage's,
// or it is this stage's gate, a notice or a question that is not the plan's.
const NO_CURRENT_DIRECTIVE = "AI-DLC is not on the build step";
const ENGINE_QUESTION_OPEN =
  "the engine is waiting for the person's answer to its recovery question";
const FINISHED_WORK_WAITS_FOR_THE_PERSON =
  "Not run: this work is finished, and this runs once the person asks for it in this chat. Tell them what it does " +
  "and let them decide.";
// A Unit's build whose Code Generation is approved: the build stays open
// until its push or Not now, so its stage still reads Code Generation, with
// nothing left to approve (unitBuildPastCodeGeneration).
const UNIT_BUILT_ASKED = "the Unit is built and approved, and its code changes only at the person's word";
// Some hosts show the refusal to the person as written: where no message of
// theirs can be named, only their sentence, since the step is theirs.
const UNIT_BUILT_SENTENCE = "Your Unit is built and approved: its code changes only when you ask for a change.";
// Where a message of theirs can stand behind a change, the step that names it
// (`log change`), set where the build is read.
let unitBuiltSaid: string | null = null;
const UNIT_CHANGE_OTHERWISE = "tell the person what you would change. It is made once they say so.";
// An AI-DLC command whose spelling the shell reading refused: in such a build,
// and while the plan question is open.
const ENGINE_SPELLING = "Run AI-DLC's command exactly as the step gives it, as a command of its own.";
// A line the guard could not read, and the way a read on it gets through.
const UNREAD_SHELL = "This shell command could not be read, so AI-DLC cannot tell whether it writes files.";
const READ_WRITTEN_OUT = "A read written out, naming each file (for example `cat src/app.ts`), runs while the plan waits.";
// What the open plan question's refusal says of a line held only for how it is
// written, set where the question is read: nothing of the build is refused
// there, so the person's sentence would not be true.
let heldForFormSaid: string | null = null;
// The lead's project at Code Generation while its Units wait on the teams: the
// board is the step there, so `next` cannot be the way on (leadWaitsOnTeams).
const TEAMS_WAIT_ASKED = "the lead's project waits on its Units, and its files change only at the person's word";
// The wait in the person's own words for the refusal (leadWaitSentence), set where the wait is read.
let teamsWaitSaid: string | null = null;

// A Unit's build past its approved Code Generation (unitPastCodeGeneration,
// which `log change` reads too): the build's Unit, or null.
async function unitBuildPastCodeGeneration(state: string | null): Promise<string | null> {
  try {
    const { unitPastCodeGeneration } = await import("../tools/aidlc-unit-teams.ts");
    return unitPastCodeGeneration(state);
  } catch {
    return null;
  }
}

// The change the agent named the person's message for (`log change --message
// <id>`): the newest UNIT_CHANGE_REQUESTED row for this Unit while its message
// still stands as a request's does (proveMessage), so the next decision of
// theirs ends it, as for a system install. Ids only; never on an unattended
// run; a row that cannot be read names nothing.
function requestedUnitChange(projectDir: string, unit: string): AuditShardEvent | null {
  if (process.env.AIDLC_UNATTENDED === "1") return null;
  try {
    return readAuditShardEvents(projectDir).findLast((row) => {
      if (row.event !== "UNIT_CHANGE_REQUESTED" || auditBlockField(row.block, "Unit") !== unit) return false;
      const id = auditBlockField(row.block, "Message Id");
      return id !== null && "message" in proveMessage(projectDir, id, "request", { request: true });
    }) ?? null;
  } catch {
    return null;
  }
}

// The lead's project waits on the teams on this state, as its last board
// recorded it: the wait for the row and the refusal's sentence, or null. Loaded
// only where no current step names Code Generation.
async function leadWaitsHere(projectDir: string, state: string | null): Promise<{ field: string; sentence: string } | null> {
  if (state === null) return null;
  try {
    const { leadWaitsOnTeams, leadWaitSentence, waitingField } = await import("../tools/aidlc-unit-teams.ts");
    const waiting = leadWaitsOnTeams(projectDir, state);
    if (waiting === null) return null;
    // Loaded only at the wait: whether anyone can take a Unit yet. It changes
    // the sentence, never the wait, so a failed read keeps the sentence for
    // Units open to take.
    let planNotShared = false;
    try {
      planNotShared = (await import("../tools/aidlc-unit.ts")).planNotSharedHere(projectDir);
    } catch {
      // The wait is said as it is for Units open to take.
    }
    return { field: waitingField(waiting), sentence: leadWaitSentence(waiting, planNotShared) };
  } catch {
    return null;
  }
}

// The person's turn behind what they asked for where nothing is built: their
// latest turn with no decision after it (the system install's rule), never on
// an unattended run.
function personsAskStands(projectDir: string): AuditShardEvent | null {
  return process.env.AIDLC_UNATTENDED === "1" ? null : standingPersonTurn(projectDir, "plain", { requests: true });
}
// Under strict every landing of the stage checks the main checkout against the
// stage's start (assertAggregateSourceBeforeMerge), so nothing else changes it
// while a parallel batch is out but the files the person asked to change
// (mainCheckoutChangeAllowed), which the landings keep.
const SWARM_MAIN_CHECKOUT_HELD =
  "While the Units are built in parallel, the main checkout changes only by their landings, so each landing can check it";
const SWARM_MAIN_CHECKOUT_LATER = "A change the person asks for in the main checkout can be made once Code Generation is over.";
// A change the parallel build does not let through anywhere else: a folder it
// did not prepare, a Unit's worktree after its plan changed, two worktrees at
// once, a step that lists no Unit.
const SWARM_CHANGE_IN_ITS_WORKTREE =
  "while the Units are built in parallel, a change goes through only inside one Unit's own prepared worktree, " +
  "with that Unit's plan as it was approved";

// --- The decision -------------------------------------------------------------

/** Per-unit evidence the main body gathers from disk. */
export interface UnitEvidence {
  /** Unit-of-work name, or null for construction/code-generation stage-level work. */
  unit: string | null;
  /** The selected record dir's code-generation-plan.md exists and is non-empty. */
  planExists: boolean;
  /** unit-test-instructions.md exists and is non-empty. */
  instructionsExist: boolean;
  /** The unit's Plan Approval question records an explicit "Approve Plan" answer. */
  approved: boolean;
  /** The plan's structured Testing Contract matches the current effective posture. */
  contractValid: boolean;
  /** The recorded approval fingerprint matches the plan, instructions, and contract. */
  fingerprintValid: boolean | null;
  receiptValid: boolean | null;
  /** The current approved Testing Contract hash, used to bind the worker brief. */
  contractHash: string | null;
  /**
   * The evaluator's own sentence when the receipt is not valid. It names what
   * retired the approval (a moved workspace source, an ended stage attempt, a
   * changed plan) so the block text can carry the remedy instead of the generic
   * "present Plan Approval" steps alone.
   */
  reason?: string;
  /**
   * The plan's terminal `## Review` appendix, when a review recorded under the
   * earlier protocol left one. The fingerprint deliberately excludes it, so it
   * was never approved as work and must not appear in a developer handoff.
   */
  reviewAppendix?: string;
}

/** The decision's verdict. `mentioned` carries the marker value(s), or the handed target where the prompt names none. */
export interface PlanApprovalVerdict {
  block: boolean;
  mentioned: string[];
  /** The handoff carried the plan's review appendix, bytes the approval excludes. */
  appendixInBrief?: boolean;
  /** What is wrong with the handoff itself, when that (not the approval) refuses it. */
  handoff?: HandoffDefect;
}

/**
 * A developer handoff that names no target or several, names one this
 * workflow does not build, carries the wrong contract line for an approved
 * plan, or carries the marker lines without the brief they head.
 */
export type HandoffDefect = "targets" | "unknown-target" | "contract" | "brief";

function approvalEvidenceIsCurrent(evidence: UnitEvidence | undefined): boolean {
  return (
    evidence?.planExists === true &&
    evidence.instructionsExist &&
    evidence.approved &&
    evidence.contractValid &&
    evidence.fingerprintValid === true &&
    evidence.receiptValid === true &&
    evidence.contractHash !== null
  );
}

export { normalizeStageName };

export { promptStageMarkers, promptUnitMarkers };

/**
 * The plan-approval dispatch decision. Pure: no I/O, no environment.
 *
 * Blocks when the dispatch targets the developer agent for code-generation
 * unless the prompt carries exactly one target marker (`AIDLC-UNIT` or the
 * stage-level `AIDLC-STAGE: code-generation`), or none where `ctx.handed`
 * names the target the start hands the plan for, that target is a known
 * approval target, and that target has approved plan evidence.
 */
export function evaluatePlanApprovalDispatch(
  toolName: string,
  subagentType: string,
  promptText: string,
  ctx: {
    currentStage: string;
    units: UnitEvidence[];
    /** The target a tool hands the brief for as the developer starts (briefHandedAtStart), when it does. */
    handed?: string | null;
  },
): PlanApprovalVerdict {
  const allow: PlanApprovalVerdict = { block: false, mentioned: [] };
  if (!DISPATCH_TOOLS.has(toolName)) return allow;
  if (subagentType !== GUARDED_AGENT) return allow;
  if (normalizeStageName(ctx.currentStage) !== GUARDED_STAGE) return allow;

  // Where a tool hands the developer its brief as it starts, a message that
  // names no target is for the step's own, and the brief is the tool's to carry.
  const handed = ctx.handed;
  const markedUnits = promptUnitMarkers(promptText);
  const markedStages = promptStageMarkers(promptText);
  if (handed !== undefined && markedUnits.length + markedStages.length === 0) {
    if (handed === null) markedStages.push(GUARDED_STAGE);
    else markedUnits.push(handed);
  }
  const mentioned = [
    ...markedUnits,
    ...markedStages.map((stage) => `stage:${stage}`),
  ];
  if (markedUnits.length + markedStages.length !== 1) {
    return { block: true, mentioned, handoff: "targets" };
  }
  const target =
    markedUnits.length === 1
      ? ctx.units.find((u) => u.unit === markedUnits[0])
      : markedStages[0] === GUARDED_STAGE
        ? ctx.units.find((u) => u.unit === null)
        : undefined;
  const contractMarkers = promptTestingContractMarkers(promptText);
  // The approval excludes a terminal review appendix from the plan, so a brief
  // that carries those bytes hands the developer work nobody approved. The
  // `brief` command produces the body-only handoff; a prompt that quotes the
  // appendix is refused whether the approval is otherwise current or not.
  const appendixInBrief =
    target !== undefined && promptCarriesReviewAppendix(promptText, target.reviewAppendix);
  const approved = approvalEvidenceIsCurrent(target);
  const contractMatches = (handed !== undefined && contractMarkers.length === 0) ||
    (contractMarkers.length === 1 && contractMarkers[0] === target?.contractHash);
  // The marker lines head the brief; alone they hand the developer none of the
  // plan or instructions the approval covers. The brief's own sections, as the
  // brief command prints them, say the brief is there.
  const briefCarried = handed !== undefined || promptCarriesBriefSections(promptText);
  const handoff: HandoffDefect | undefined = target === undefined
    ? "unknown-target"
    : approved && !contractMatches ? "contract" : approved && !briefCarried ? "brief" : undefined;
  return {
    block: target === undefined || !approved || !contractMatches || appendixInBrief || !briefCarried,
    mentioned,
    ...(appendixInBrief ? { appendixInBrief: true } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

/** One line of each of the brief's section families, whitespace-folded: the
 *  plan and instructions headings in their fence-on or fence-off wording. */
export function promptCarriesBriefSections(promptText: string): boolean {
  const fold = (text: string): string => text.replace(/\s+/g, " ").trim();
  const folded = fold(promptText);
  return WORKER_BRIEF_SECTIONS.every((family) => family.some((heading) => folded.includes(fold(heading))));
}

function promptCarriesReviewAppendix(
  promptText: string,
  appendix: string | undefined,
): boolean {
  if (!appendix) return false;
  const fold = (text: string): string => text.replace(/\s+/g, " ").trim();
  // The heading alone is not evidence: a brief may legitimately mention that a
  // review exists. The appendix's content lines are.
  const content = fold(appendix.replace(/^\s*##[ \t]*Review\b[^\n]*/i, ""));
  if (content.length === 0) return false;
  return fold(promptText).includes(content);
}

// The step this call judged, so a refusal names that step's own `next`
// (stepNextCommand): an isolated Code Generation run's while its attempt is
// open, since a bare `next` routes the main workflow. Reset at the start of
// every call, since an adapter can run several calls through this module
// (runHookHere), and the command is worked out only when a refusal names it.
let judgedStep: { projectDir: string; marker: ActiveDirectiveMarker | null; next?: string } | null = null;
// AI-DLC's own `next` in the call, when it carries the person's words in a
// request file (mutationIntent): a refusal names it, flags and file whole, in
// place of the step's `next`, so their words go on with it. Kept out of
// stepNext, which also names the `next` run again after their answer, when the
// file is gone. Reset with judgedStep.
let judgedNext: EngineInvocation | null = null;

function workflowNext(): string {
  return `${aidlcToolInvocation("orchestrate")} next`;
}

function stepNext(): string {
  if (judgedStep === null) return workflowNext();
  judgedStep.next ??= stepNextCommand(judgedStep.projectDir, judgedStep.marker);
  return judgedStep.next;
}

// Every command a refusal names is spelled the way this install runs it, so
// the agent can run it as printed (the native `aidlc engine ...`, or the
// source tree's `bun <harness-dir>/tools/...`), and `next` is always named
// with how to run it so this guard reads it as that command. The `next --stage`
// a held jump's wait names is the invocation its claim is hashed over
// (nextStageInvocation).
function nextOnItsOwn(wayOn: EngineInvocation | null = null): string {
  const step = wayOn ?? judgedNext;
  const command = step === null ? stepNext() : renderEngineInvocation(step);
  return `\`${command}\` ${AS_ITS_OWN_COMMAND}`;
}

/** The Code Generation targets the current step builds (null: the zero-Unit stage-level work). */
export type BriefTargets = Array<string | null>;

function issuanceTargets(issued: CodeGenerationIssuance): BriefTargets {
  return issued.kind === "invoke-swarm" ? issued.units : [issued.unit?.trim() || null];
}

// The `brief` that hands the developer one target and its contract, for the
// targets the current step builds, else for the one target the handoff names.
// Never a placeholder: a refusal names only commands that run as printed.
function briefCommand(mentioned: string[], targets: BriefTargets | null = null): string {
  const tool = aidlcToolInvocation("testing-posture");
  const named = targets && targets.length > 0
    ? targets
    : mentioned.length === 1
      ? [mentioned[0] === `stage:${GUARDED_STAGE}` ? null : mentioned[0]]
      : null;
  if (named === null) {
    return `\`${tool} brief\` for the target the current step names (\`--unit\` and its Unit, or ` +
      "`--stage-level` for zero-Unit work)";
  }
  return named
    .map((unit) => `\`${tool} brief ${unit === null ? "--stage-level" : `--unit ${quoteCommandArgument(unit)}`}\``)
    .join(" or ");
}

export function appendixBlockReason(mentioned: string[]): string {
  const scope =
    mentioned[0] === `stage:${GUARDED_STAGE}`
      ? "the zero-Unit stage-level implementation"
      : `unit ${mentioned[0]}`;
  return (
    `Code generation cannot start for ${scope} because the developer handoff carries the ` +
    "plan's terminal `## Review` appendix. That appendix is excluded from the approval " +
    "fingerprint, so nobody approved it as work. Hand the developer the plan BODY and the " +
    `unit-test instructions only: run ${briefCommand(mentioned)} and ` +
    "pass its output verbatim, then retry the handoff."
  );
}

// The last clause of a refusal that waits on the plan: what `next` does with
// it. With plan approval on, next asks the person. With it off for this work,
// next starts the build without asking anyone, so the clause says that and
// tells the agent not to ask for an approval nobody wants. The agent repeats
// these words to the person, so the clause names no engine part and no
// switch: the command it follows is already named once, and "it" is enough.
// An isolated run's build comes from that command again, never a bare `next`.
function nextAfterPlanClause(planApprovalOff: boolean, handsOver: boolean): string {
  if (planApprovalOff) {
    return "plan approval is off for this work, so it starts the build without asking anyone; " +
      "do not ask the person to approve the plan.";
  }
  const again = stepNext() === workflowNext() ? "the `next`" : "that command again";
  return handsOver
    ? `the engine asks the person to approve the plan, and ${again} after their answer hands over the build.`
    : "the engine asks the person to approve it before any code is written.";
}

// The block reason handed back to the conductor through the harness's
// PreToolUse error channel. Self-explaining and redirecting: it names the
// missing evidence and the exact stage steps that produce it, so the
// conductor self-corrects instead of retrying the same call.
export function blockReason(
  mentioned: string[],
  detail: string | null = null,
  targets: BriefTargets | null = null,
  planApprovalOff = false,
): string {
  const scope =
    mentioned.length === 1
      ? mentioned[0] === `stage:${GUARDED_STAGE}`
        ? "the zero-Unit stage-level implementation"
        : `unit ${mentioned[0]}`
      : mentioned.length > 1
        ? `one target, but the brief names several (${mentioned.join(", ")})`
        : "one target, but the brief does not name it";
  return (
    `Code generation cannot start for ${scope} because its plan and test instructions are ` +
    `not approved yet.${detail ? ` Reason: ${detail.replace(/\.+$/, "")}.` : ""} Finish code-generation-plan.md and ` +
    `unit-test-instructions.md, then run ${nextOnItsOwn()}: ${nextAfterPlanClause(planApprovalOff, true)} Then hand the ` +
    `developer the output of ${briefCommand(mentioned, targets)} first, as printed: it names the one ` +
    "target and its Testing Contract."
  );
}

// A developer handoff refused for what is wrong with the handoff itself, so
// it never says the plan is unapproved when it is approved.
export function handoffBlockReason(
  mentioned: string[],
  cause: HandoffDefect,
  targets: BriefTargets | null = null,
): string {
  const what = cause === "targets"
    ? mentioned.length > 1
      ? `names several targets (${mentioned.join(", ")})`
      : "names no target"
    : cause === "unknown-target"
      ? `names ${mentioned[0]}, which is not a Code Generation target of this workflow`
      : cause === "brief"
        ? "carries the marker lines without the brief they head"
        : "has an AIDLC-TESTING-CONTRACT line that is missing, repeated, or not the approved plan's";
  return (
    `Code generation cannot start: the developer handoff ${what}. Hand the developer the output of ` +
    `${briefCommand(mentioned, targets)} first, exactly as printed: it names the one target and its ` +
    "Testing Contract. Do not write AIDLC-UNIT, AIDLC-STAGE, or AIDLC-TESTING-CONTRACT lines yourself."
  );
}

/**
 * The evaluator's reason for the first mentioned target whose receipt is not
 * valid, or null when every mentioned target is approved or unknown.
 */
export function receiptDetail(
  evidence: UnitEvidence[],
  mentioned: string[],
): string | null {
  for (const name of mentioned) {
    const unit = name === `stage:${GUARDED_STAGE}` ? null : name;
    const match = evidence.find((entry) => entry.unit === unit);
    if (match && !match.receiptValid && match.reason) return match.reason;
  }
  return null;
}

// The refused path or command can come from the workspace, so it stays out of
// the refusal: the agent knows what it tried, and the way on is the same. A
// shell command the guard could not read (a variable, a loop, inline code) may
// only read, so it is said to be unread, not a write, with the way a read gets
// through: written out plainly, the POSIX and the PowerShell readings both read
// it. AI-DLC's own command on a line read whole, in a spelling the reading
// refused, and a tool that is no shell, get the general refusal: the way on for
// them is not a read. A line that also hands apply_patch a patch nobody has read
// is the unread kind.
export function mutationBlockReason(
  unit: string | null,
  opaqueShell = false,
  detail: string | null = null,
  planApprovalOff = false,
  finished = false,
  unreadShell = false,
  patchUnseen = false,
  // Codex on Windows: an agent there takes the heredoc form for one PowerShell
  // cannot run, and Codex applies it before any shell does.
  codexOnWindows = false,
  // AI-DLC's own command stands on the unread line, so its way on is said too.
  engineOnLine = false,
): string {
  const scope = unit === null ? "the zero-Unit stage-level implementation" : `unit ${unit}`;
  const unread = opaqueShell && unreadShell;
  const unreadLine = unread ? `${UNREAD_SHELL} ` : "";
  const action = unread
    ? "run it"
    : opaqueShell
    ? "run mutation-capable shell commands"
    : "modify workspace paths";
  // A build reviewed under its plan, whose contract moved after the review, and
  // whose plan the person has not asked to see again (codeGenerationBuildFinishes):
  // the moved contract is for the next plan, so no approval is promised. A
  // developer handoff refused for such a build keeps the ordinary refusal, which
  // names `next` too.
  if (finished) {
    return (
      unreadLine +
      `Code generation cannot ${action} for ${scope}: its build was reviewed under the approved plan, and ` +
      "the Testing Contract changed after that review, which applies from the next plan. Writes inside the " +
      `selected code-generation record directory remain available. Run ${nextOnItsOwn()}: it says what this ` +
      "build does next."
    );
  }
  return (
    unreadLine +
    `Code generation cannot ${action} for ${scope} because ` +
    `the plan, unit-test instructions, and current Testing Contract do not have a current ` +
    `matching approval.${detail ? ` Reason: ${detail.replace(/\.+$/, "")}.` : ""}` +
    (unread ? ` ${READ_WRITTEN_OUT}${engineOnLine ? ` ${ENGINE_SPELLING}` : ""}` : "") +
    (unread && patchUnseen
      ? " An apply_patch with its patch in the command itself (`apply_patch <<'PATCH'`, the patch, then `PATCH` on its own line) is read as the writes it names." +
        (codexOnWindows ? " On Windows Codex applies that form itself, before PowerShell reads it, so it works there too." : "")
      : "") +
    " Writes inside the selected code-generation record directory remain " +
    `available for planning. When the plan is ready, run ${nextOnItsOwn()}: ${nextAfterPlanClause(planApprovalOff, false)}`
  );
}

// What a person (and the conductor) needs while the engine's own question is
// open: what still works and the one move that ends the wait. No authority
// wording: nothing is stale, the engine is waiting for an answer.
function engineQuestionOpenReason(): string {
  return (
    "Code changes wait while AI-DLC's recovery question is open. Answer it first: " +
    `run ${nextOnItsOwn()} to show the question again, then carry out the choice the person makes. ` +
    "Reading, `next`, and the commands that carry out the choice they picked still work, " +
    "as do the record-folder edits a picked fix needs."
  );
}

/**
 * Where the person's approval stands for the target a stale or waiting
 * directive was building: they approved these files; they approved an earlier
 * version and a lowered fence lets the build go on with the changes; or plan
 * approval is off for this work, so nobody was asked.
 */
interface PlanStanding {
  scope: string;
  stands: "approved" | "earlier" | "off";
}

// What ends an authority refusal, said the same way under every Guard Policy:
// what is stale, where the person's approval stands when it does, and the fresh
// `next` that issues the current step again, or for a jump the person asked for
// the step its wait lets it through after (`wayOn`, from jumpIsPersonsMove).
// The agent never asks the person again for a judgement they already gave.
function authorityRemedy(
  reason: string,
  standing: PlanStanding | null,
  asked: ReturnType<typeof planApprovalAskState> = null,
  editingReply: string | null = null,
  wayOn: EngineInvocation | null = null,
): string {
  if (reason === ENGINE_QUESTION_OPEN) return engineQuestionOpenReason();
  if (reason === UNIT_BUILT_ASKED) return unitBuiltSaid ?? UNIT_BUILT_SENTENCE;
  if (reason === ENGINE_SPELLING) return ENGINE_SPELLING;
  if (reason === TEAMS_WAIT_ASKED) return teamsWaitSaid ?? reason;
  if (reason === PLAN_APPROVAL_ASK_OPEN) {
    // The question is still open, so only an approval of these exact files is
    // the person's approval; any other answer they gave is carried out by `next`.
    if (standing?.stands === "approved") {
      return `The person has approved the plan for ${standing.scope}. Run ${nextOnItsOwn()}, ` +
        "and follow the step it prints.";
    }
    if (asked === "answered") {
      return `The person has answered the plan question. Run ${nextOnItsOwn()}, and follow the step ` +
        "it prints: it carries out their choice. Do not show them the question again.";
    }
    // Once they reply while editing, the ask tool's step records it (editingReply).
    if (asked === "editing") {
      return editingReply
        ? `The person is editing the plan files themselves and has replied since: ${editingReply}. Then run ` +
          `${nextOnItsOwn()}, and follow the step it prints.`
        : "The person is editing the plan files themselves: leave those files to them. When they say " +
          `they are done, run ${nextOnItsOwn()}, and follow the step it prints.`;
    }
    // Some hosts show this refusal to the person as written, so it is only their
    // sentence; the agent's steps for it are in the skill's refusal clause. That
    // clause ends the turn, so a line held for how it is written gets its own words.
    return heldForFormSaid ?? "Nothing is built or changed while the plan waits for your approval.";
  }
  const stands = standing === null
    ? ""
    : standing.stands === "earlier"
      ? `The person approved an earlier version of the plan for ${standing.scope}, and the Guard Policy ` +
        "lets the build go on with the changes: do not ask them to approve it again yourself. "
      : standing.stands === "off"
        ? `Plan approval is off for the plan for ${standing.scope}, so it needs no approval: ` +
          "do not ask the person to approve it. "
        : `The plan for ${standing.scope} is already approved: do not ask the person to approve it again yourself. `;
  return `${reason}. ${stands}Run ${nextOnItsOwn(wayOn)}, and follow the step it prints.`;
}

function authorityBlockReason(
  reason: string,
  standing: PlanStanding | null = null,
  asked: ReturnType<typeof planApprovalAskState> = null,
  editingReply: string | null = null,
  wayOn: EngineInvocation | null = null,
  // For a write held while the Units are built: the step the person's own request takes.
  heldWayOn: string | null = null,
): string {
  if (reason === SWARM_MAIN_CHECKOUT_HELD) {
    return `${authorityRemedy(reason, standing)} ${heldWayOn ?? SWARM_MAIN_CHECKOUT_LATER}`;
  }
  if (
    reason === ENGINE_QUESTION_OPEN || reason === PLAN_APPROVAL_ASK_OPEN || reason === UNIT_BUILT_ASKED ||
    reason === ENGINE_SPELLING || reason === TEAMS_WAIT_ASKED
  ) {
    return authorityRemedy(reason, standing, asked, editingReply);
  }
  return (
    "Code generation cannot start: " +
    authorityRemedy(reason, standing, null, null, wayOn)
  );
}

// Where the person's approval stands for the target a stale or waiting
// directive was building, judged the way `next` judges it when it issues that
// directive again: receipt-backed approval of these exact files, or (with the
// fence lowered) an earlier approval the build may go on from. Null when
// neither holds, or when that cannot be told, so nothing is claimed.
function planStanding(projectDir: string, marker: ActiveDirectiveMarker | null): PlanStanding | null {
  if (marker?.version !== 2 || normalizeStageName(marker.stage) !== GUARDED_STAGE) return null;
  const issued = codeGenerationIssuance(marker, true);
  if (issued === null) return null;
  const targets = issuanceTargets(issued);
  const kinds = new Set<PlanStanding["stands"]>();
  try {
    for (const unit of targets) {
      const approval = evaluateCodeGenerationApproval(projectDir, { unit }, issued);
      // Plan approval off built this plan without asking: nobody approved it.
      if (approval.skipped) {
        kinds.add("off");
        continue;
      }
      if (approval.ok) {
        kinds.add("approved");
        continue;
      }
      if (!codeGenerationExecutionAllowed(projectDir, { unit }, approval, issued)) return null;
      kinds.add("earlier");
    }
  } catch {
    return null;
  }
  // Mixed standings across a group are said as the least the person gave.
  const stands = kinds.has("earlier") ? "earlier" : kinds.has("approved") ? "approved" : "off";
  return {
    scope: issued.kind === "invoke-swarm"
      ? `Units ${targets.join(", ")}`
      : targets[0] === null ? "the zero-Unit stage-level implementation" : `unit ${targets[0]}`,
    stands,
  };
}

// Why the step went out of date, when the write that did it was recorded (the
// chat compacted, the state moved). Empty when nothing was recorded.
function outOfDateClause(marker: ActiveDirectiveMarker): string {
  const why = activeDirectiveOutOfDateReason(marker);
  return why === null ? "" : `: ${why}`;
}

// The refusal's reason for a step that is not the build: why it went out of
// date when that was recorded, else `otherwise`.
function staleOr(marker: ActiveDirectiveMarker, otherwise: string): string {
  return activeDirectiveOutOfDateReason(marker) ?? otherwise;
}

// --- Evidence gathering ---------------------------------------------------------

// The workflow's known units: the compiled bolt DAG when one resolves, plus
// every existing construction/<unit>/ dir (incremental scopes skip
// units-generation, so a conductor-chosen unit dir is the only register
// there). A malformed DAG contributes nothing - the dir listing still stands.
export function knownUnits(projectDir: string, recordDir: string): string[] {
  const units = new Set<string>();
  try {
    const dag = resolveBoltDag(projectDir);
    if (dag.state === "ok") for (const u of dag.units) units.add(u);
  } catch {
    // DAG resolution is best-effort here.
  }
  try {
    const constructionDir = join(recordDir, "construction");
    if (existsSync(constructionDir)) {
      for (const entry of readdirSync(constructionDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== GUARDED_STAGE) units.add(entry.name);
      }
    }
  } catch {
    // Unreadable construction dir - the DAG set (possibly empty) stands.
  }
  return Array.from(units);
}

/** The plan's terminal review appendix for a target, or undefined when it has none. */
function planAppendixFor(projectDir: string, unit: string | null): string | undefined {
  try {
    const plan = readFileSync(
      join(codeGenerationRecordDir(projectDir, unit), "code-generation-plan.md"),
      "utf-8",
    );
    const appendix = planReviewAppendix(plan);
    return appendix.trim().length > 0 ? appendix : undefined;
  } catch {
    return undefined;
  }
}

export function gatherUnitEvidence(projectDir: string, units: string[], issued?: CodeGenerationIssuance): UnitEvidence[] {
  return units.map((unit) => {
    const approval = evaluateCodeGenerationApproval(projectDir, { unit }, issued);
    const reviewAppendix = planAppendixFor(projectDir, unit);
    return {
      unit,
      planExists: approval.planExists,
      instructionsExist: approval.instructionsExist,
      approved: approval.approved,
      contractValid: approval.contractValid,
      fingerprintValid: approval.fingerprintValid,
      receiptValid: approval.receiptValid,
      contractHash: approval.contractHash,
      ...(approval.ok ? {} : { reason: approval.reason }),
      ...(reviewAppendix === undefined ? {} : { reviewAppendix }),
    };
  });
}

export function gatherApprovalEvidence(projectDir: string, units: string[], issued?: CodeGenerationIssuance): UnitEvidence[] {
  const stageApproval = evaluateCodeGenerationApproval(projectDir, { unit: null }, issued);
  const reviewAppendix = planAppendixFor(projectDir, null);
  return [
    {
      unit: null,
      planExists: stageApproval.planExists,
      instructionsExist: stageApproval.instructionsExist,
      approved: stageApproval.approved,
      contractValid: stageApproval.contractValid,
      fingerprintValid: stageApproval.fingerprintValid,
      receiptValid: stageApproval.receiptValid,
      contractHash: stageApproval.contractHash,
      ...(stageApproval.ok ? {} : { reason: stageApproval.reason }),
      ...(reviewAppendix === undefined ? {} : { reviewAppendix }),
    },
    ...gatherUnitEvidence(projectDir, units, issued),
  ];
}

function isWithinDir(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function sameDirectoryIdentity(left: string, right: string): boolean {
  try {
    const actual = lstatSync(left, { bigint: true });
    const expected = lstatSync(right, { bigint: true });
    return actual.isDirectory() && expected.isDirectory() &&
      actual.ino !== 0n && actual.ino === expected.ino && actual.dev === expected.dev;
  } catch {
    return false;
  }
}

function isTrustedRecordTarget(
  projectDir: string,
  target: string,
  recordDir: string,
): boolean {
  try {
    const projectLexical = resolve(projectDir);
    const projectReal = realpathSync(projectLexical);
    const targetAbs = resolve(target);
    const recordAbs = resolve(recordDir);
    assertNoSymlinkInChainOrThrow(
      projectReal,
      relative(projectLexical, recordAbs),
    );
    assertNoSymlinkInChainOrThrow(
      projectReal,
      relative(projectLexical, targetAbs),
    );
    return isWithinDir(targetAbs, recordAbs);
  } catch {
    return false;
  }
}

// A write the person asks for while the plan waits, beside the build: a file
// in the project, outside AI-DLC's own folders and reached through no symlink,
// that the waiting plans do not name. The project is the workspace and every
// repo the person mapped elsewhere (insideProject's rule); a mapped repo's file
// is spelled as the plans name it, `<repo>/<path>`, and its links are read from
// that repo's folder. A named folder covers what is under it, and a bare file
// name covers that name anywhere. When the plans name no path, only a document
// (Markdown or plain text) is beside the build.
const DOCUMENT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc"]);

function isPlanWaitSideWrite(projectDir: string, target: string, planPaths: string[] | null): boolean {
  let spelled: string;
  try {
    const projectLexical = resolve(projectDir);
    const targetAbs = resolve(target);
    const mapped = mappedRepoTarget(projectDir, targetAbs);
    if (mapped !== null) {
      assertNoSymlinkInChainOrThrow(realpathSync(mapped.root), relative(mapped.root, targetAbs));
      spelled = mapped.spelled;
    } else {
      if (targetAbs === projectLexical || !isWithinDir(targetAbs, projectLexical)) return false;
      if (
        isWithinDir(targetAbs, resolve(dirname(spacesRoot(projectDir)))) ||
        isWithinDir(targetAbs, resolve(projectLexical, harnessDir()))
      ) return false;
      assertNoSymlinkInChainOrThrow(realpathSync(projectLexical), relative(projectLexical, targetAbs));
      spelled = relative(projectLexical, targetAbs).split(sep).join("/");
    }
  } catch {
    return false;
  }
  if (planPaths === null || planPaths.length === 0) return DOCUMENT_EXTENSIONS.has(extname(target).toLowerCase());
  return !plansNamePath(spelled, planPaths);
}

// A path into the project spelled another way than the project is (a Windows
// 8.3 short name, a linked parent folder, a drive letter substituted for the
// project folder, which is a drive root), spelled from the project folder, so
// every check reads it as the project's own. The folder is found by identity
// and what lies under it stays as written, so a link inside is still seen.
function inProjectSpelling(projectDir: string, target: string): string {
  const projectLexical = resolve(projectDir);
  if (isWithinDir(target, projectLexical)) return target;
  for (let folder = target; ; folder = dirname(folder)) {
    if (sameDirectoryIdentity(folder, projectLexical)) return join(projectLexical, relative(folder, target));
    if (dirname(folder) === folder) return target;
  }
}

// A write outside the project is never the plan's business. The project is
// the workspace and every repo the person mapped elsewhere (insideProject owns
// that rule), so a build writing into a mapped repo waits for its plan as a
// write into a repo inside the workspace does.
function isOutsideProject(projectDir: string, target: string): boolean {
  return !insideProject(projectDir, target);
}

// Whether the target's build is finished and `next` hands over its finish
// (codeGenerationBuildFinishes), loaded only for a write already refused. False
// when that module cannot be read, which keeps the ordinary refusal.
function buildFinishes(projectDir: string, unit: string | null): boolean {
  try {
    const ask = require("../tools/aidlc-plan-approval-ask.ts") as typeof import("../tools/aidlc-plan-approval-ask.ts");
    return ask.codeGenerationBuildFinishes(projectDir, unit);
  } catch {
    return false;
  }
}

// The files and folders the waiting plans name, loaded only while the engine's
// Plan Approval question is open, or one target's plan before it is asked.
// Null when that module cannot be read.
function planApprovalPlanNamedPaths(projectDir: string, unit?: string | null): string[] | null {
  try {
    const ask = require("../tools/aidlc-plan-approval-ask.ts") as typeof import("../tools/aidlc-plan-approval-ask.ts");
    return unit === undefined ? ask.planApprovalPlanNamedPaths(projectDir) : ask.codeGenerationPlanNamedPaths(projectDir, unit);
  } catch {
    return null;
  }
}

// The files the parked build's plans name as they are on disk: the stage-level
// plan's and each known Unit's with no Code Generation completion on record. A
// built Unit's files are beside the build, as they are at the next Unit's plan
// question; a ledger that cannot be read leaves every Unit's plan waiting. Null
// when a plan cannot be read.
function parkedBuildPlansNamedPaths(projectDir: string): string[] | null {
  let built = new Set<string>();
  try {
    built = unitCompletedReceipts(projectDir, GUARDED_STAGE);
  } catch {
    // Every Unit's plan waits.
  }
  const named: string[] = [];
  for (const unit of [null, ...knownUnits(projectDir, docsRoot(projectDir)).filter((unit) => !built.has(unit))]) {
    const paths = planApprovalPlanNamedPaths(projectDir, unit);
    if (paths === null) return null;
    named.push(...paths);
  }
  return named;
}

// While the build is not running, only the build waits: a call that is not
// AI-DLC's own command the admission holds and whose every seen target is
// beside the build against the plans `planPaths` reads (read only when there
// is a target), so a command that names no file it writes passes.
function besideTheBuild(projectDir: string, mutation: MutationIntent, planPaths: () => string[] | null): boolean {
  if (mutation.engineRefused) return false;
  const paths = mutation.targets.length > 0 ? planPaths() : null;
  return mutation.targets.every((candidate) => isPlanWaitSideWrite(projectDir, candidate, paths));
}

// Whether a review of the target waits for its verdict; false where that cannot
// be read, so the build starts as ever. Asked last, since it walks the record.
// `sourceState: null`: the answer needs no walk of the project's source.
// `reviewClass`: any but `none` reads the same requests, and with reviews off for
// the work the person may still ask for one, so the work's own is not asked.
function reviewWaits(projectDir: string, state: string, unit: string | null): boolean {
  try {
    const stage = findStageBySlug(GUARDED_STAGE);
    return !!stage?.reviewer &&
      freshReviewReceipts(projectDir, state, stage, { reviewClass: "adversarial", sourceState: null }).awaitingVerdict?.has(unit ?? "") === true;
  } catch {
    return false;
  }
}

// While the engine's Plan Approval question is open and the person has replied,
// a file-tool write of exactly one of the asked plans' own plan or test
// instructions (planApprovalReplyEditableFiles), reached through no symlink and
// not hard-linked to another file, carries out what they asked with their
// answer. Their answer approves no plan changed after they sent it: `next` asks
// about the changed one.
function isRepliedPlanFileTarget(projectDir: string, target: string, editable: string[]): boolean {
  try {
    const projectLexical = resolve(projectDir);
    const targetAbs = resolve(target);
    if (!editable.some((file) => normalizeDriveLetter(resolve(file)) === normalizeDriveLetter(targetAbs))) return false;
    assertNoSymlinkInChainOrThrow(realpathSync(projectLexical), relative(projectLexical, targetAbs));
    const existing = lstatSync(targetAbs, { throwIfNoEntry: false });
    return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(targetAbs, existing));
  } catch {
    return false;
  }
}

// The listed Unit `prepare` bound a Bolt worktree to: `folder` is a folder
// directly under `.aidlc/worktrees/`, reached through no symlink, whose own
// delegated approval (written by `prepare`) lets that Unit build. The judgement
// is the one the worker's own hook makes inside the worktree, so a lowered
// fence counts here exactly as it counts there, and a plan changed since
// approval refuses here as it does there. Null for any other folder, or one
// bound to no listed Unit.
function worktreeBoundUnit(projectDir: string, folder: string, units: readonly string[]): string | null {
  try {
    const projectLexical = resolve(projectDir);
    const root = resolve(worktreesDir(projectDir));
    const folderAbs = resolve(folder);
    const inside = relative(root, folderAbs);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || /[\\/]/.test(inside)) return null;
    assertNoSymlinkInChainOrThrow(realpathSync(projectLexical), relative(projectLexical, folderAbs));
    if (!lstatSync(folderAbs, { throwIfNoEntry: false })?.isDirectory()) return null;
    return units.find((unit) => codeGenerationExecutionAllowed(folderAbs, { unit })) ?? null;
  } catch {
    return null;
  }
}

// The one prepared Bolt worktree every target lies in, named as the listed
// Unit the engine bound it to (worktreeBoundUnit). Null when a target lies
// elsewhere, names the folder itself, or when two worktrees are named.
function preparedBoltWorktreeUnit(projectDir: string, targets: string[], units: readonly string[]): string | null {
  try {
    const projectLexical = resolve(projectDir);
    const projectReal = realpathSync(projectLexical);
    const root = resolve(worktreesDir(projectDir));
    let worktree: string | null = null;
    for (const target of targets) {
      const targetAbs = resolve(target);
      const inside = relative(root, targetAbs);
      if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
      const folder = resolve(root, inside.split(/[\\/]/)[0]);
      if (folder === targetAbs || (worktree !== null && worktree !== folder)) return null;
      worktree = folder;
      assertNoSymlinkInChainOrThrow(projectReal, relative(projectLexical, targetAbs));
    }
    return worktree === null ? null : worktreeBoundUnit(projectDir, worktree, units);
  } catch {
    return null;
  }
}

// Every target is a file of a landing AI-DLC staged in the main checkout for
// one of `units` that git could not merge or that was combined since, or, for a
// clean merge whose commit the person's hook refused, that the landing staged
// (the landing owns which: stagedLandingClashFiles), reached through no
// symlink and linked to no other file. Loaded only here, off every other tool
// call's path.
async function landingClashFilesOnly(projectDir: string, targets: string[], units: readonly string[]): Promise<boolean> {
  if (units.length === 0) return false;
  try {
    const { stagedLandingClashFiles } = await import("../tools/aidlc-worktree.ts");
    const files = new Set(stagedLandingClashFiles(projectDir, units));
    if (files.size === 0) return false;
    const projectLexical = resolve(projectDir);
    const projectReal = realpathSync(projectLexical);
    return targets.every((target) => {
      const targetAbs = resolve(target);
      const inside = relative(projectLexical, targetAbs);
      if (!files.has(inside.split(sep).join("/"))) return false;
      assertNoSymlinkInChainOrThrow(projectReal, inside);
      const existing = lstatSync(targetAbs, { throwIfNoEntry: false });
      return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(targetAbs, existing));
    });
  } catch {
    return false;
  }
}

// The composer's grid proposal (composerProposalPath) is engine scratch that
// only validate-grid reads: not source, not a plan file, and nothing reads an
// approval from it. A composition requested while Code Generation is current
// writes it before its own approval gate. Exactly that file, reached through no
// symlink and not hard-linked to another file, is exempt.
// A stage's own record output inside AI-DLC's records (`aidlc/spaces`): reached
// through no symlink, not hard-linked to another file, and not the work's state,
// audit trail, receipts or engine control files, which only the engine writes.
function isStageRecordOutput(projectDir: string, target: string): boolean {
  try {
    const projectLexical = resolve(projectDir);
    const targetAbs = resolve(target);
    const inside = relative(resolve(spacesRoot(projectDir)), targetAbs);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return false;
    const segments = inside.split(/[\\/]/);
    if (
      basename(targetAbs) === "aidlc-state.md" || basename(targetAbs) === "intents.json" ||
      segments.includes("audit") || segments.includes(".aidlc-plan-approval")
    ) return false;
    // Inside the engine's control folder only the reviewer's own records are
    // the agent's to write: a review file and the reviewer dispatch record.
    const engine = segments.indexOf(".aidlc-engine");
    if (engine >= 0) {
      const within = segments.slice(engine + 1);
      const reviewerRecord = (within[0] === "reviews" && within.length > 1) ||
        (within.length === 1 && within[0] === "reviewer-dispatch.json");
      if (!reviewerRecord) return false;
    }
    assertNoSymlinkInChainOrThrow(realpathSync(projectLexical), relative(projectLexical, targetAbs));
    const existing = lstatSync(targetAbs, { throwIfNoEntry: false });
    return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(targetAbs, existing));
  } catch {
    return false;
  }
}

// The record folders where the agent writes text only the engine reads
// (ENGINE_TEXT_DIRS): a person's answer text for `log answer --details-file`,
// and a stage's learnings picks for `learnings persist` (#1592), which runs
// while Code Generation is still the current stage. A plain file inside the
// work's own record, reached through no link. Writing it changes nothing and
// builds nothing.
function isEngineTextTarget(projectDir: string, target: string): boolean {
  try {
    const record = docsRoot(projectDir);
    if (!record || !ENGINE_TEXT_DIRS.some((dir) => isTrustedRecordTarget(projectDir, target, join(record, dir)))) {
      return false;
    }
    const existing = lstatSync(resolve(target), { throwIfNoEntry: false });
    return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(resolve(target), existing));
  } catch {
    return false;
  }
}

// A project folder where the agent writes a person's request for `next
// --request-file` (REQUEST_TEXT_DIRS: this release's, or the one a chat that
// loaded an earlier release's text names): a plain file directly inside it, the
// only place the engine reads it, reached through no link. Writing it changes
// nothing and builds nothing; the engine reads the file and removes it.
function isRequestTextTarget(projectDir: string, target: string): boolean {
  try {
    const folder = REQUEST_TEXT_DIRS.map((dir) => join(projectDir, dir))
      .find((candidate) => normalizeDriveLetter(dirname(resolve(target))) === normalizeDriveLetter(resolve(candidate)));
    if (folder === undefined) return false;
    if (!isTrustedRecordTarget(projectDir, target, folder)) return false;
    const existing = lstatSync(resolve(target), { throwIfNoEntry: false });
    return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(resolve(target), existing));
  } catch {
    return false;
  }
}

function isComposerProposalTarget(projectDir: string, target: string): boolean {
  try {
    const projectLexical = resolve(projectDir);
    const targetAbs = resolve(target);
    if (normalizeDriveLetter(targetAbs) !== normalizeDriveLetter(resolve(composerProposalPath(projectDir)))) {
      return false;
    }
    assertNoSymlinkInChainOrThrow(realpathSync(projectLexical), relative(projectLexical, targetAbs));
    const existing = lstatSync(targetAbs, { throwIfNoEntry: false });
    return existing === undefined || (existing.isFile() && singleOrSyncUploadLinked(targetAbs, existing));
  } catch {
    return false;
  }
}

interface MutationIntent {
  targets: string[];
  opaqueShell: boolean;
  shellCommand: string | null;
  /** False when the lexer could not read the whole command: a variable or
   *  substitution, whitespace or an operator it does not decode, a shell or
   *  evaluator (a shell script, inline code) that runs text it cannot see, a
   *  write through an option, or a PowerShell command not read as plain. */
  readable?: boolean;
  /** AI-DLC's own command that the shell reading or engineCommandAdmitted refuses. */
  engineRefused?: boolean;
  /** A line the lexer could not read whole that names AI-DLC, wrapped or not. */
  hidesEngine?: boolean;
  /** An apply_patch whose patch nobody has read: fed after it starts, or Codex's
   *  patch mode with an operand the reader cannot see (unseenPatch) or on a line
   *  read only in part. */
  patchUnseen?: boolean;
  /** AI-DLC's own command refused as the line's only command, read whole. */
  engineAlone?: boolean;
  /** `engineRefused` for how the line is written: no AI-DLC command on it is held
   *  for a condition of its own (engineCommandAdmitted). */
  engineForm?: boolean;
  /** A command on the line is AI-DLC's by its name or its tool path, not only
   *  by a word the reading takes for one (runsHiddenCommand). */
  engineNamed?: boolean;
  /** The line writes to a word no file could be read from (a pattern, a variable). */
  unnamedWrite?: boolean;
  /** AI-DLC's own `next` on the line that carries a request file, when its reading admits it. */
  ownNext?: EngineInvocation;
}

function normalizedCommandName(name: string): string {
  return basename(name).toLowerCase().replace(/\.exe$/, "");
}

// A recorded switch turned off or back on, and nothing else: `config flags`
// with --bypass and --clear-bypass pairs, an optional layer, this project,
// and output options.
// Turning a check back on never waits for anything. Turning one off is the
// person's call, so while a plan waits it passes once a person has spoken since
// the last decision: the agent is running what they asked for, and the engine
// then tells them which check is off, what it is for, and that the way back is
// there. An unattended
// driver has no person behind it, so it never turns one off here.
// Options that only choose a layer, confirm, or shape the output.
const RECORDED_SWITCH_OPTIONS = new Set([
  "--local", "--project", "--global", "--yes", "--json", "--quiet", "--no-color", "--verbose",
]);

function recordedSwitchChangeAdmitted(projectDir: string, args: readonly string[]): boolean {
  if (args[0] !== "config" || args[1] !== "flags") return false;
  let changes = false;
  let lowers = false;
  // Plan approval's own switch stands only on what can turn plan approval off
  // while a plan question waits (planApprovalOffStands).
  let planApprovalOff = false;
  for (let index = 2; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--bypass" || arg === "--clear-bypass") {
      const name = args[++index] ?? "";
      if (!(RECORDABLE_PROJECT_BYPASSES as readonly string[]).includes(name)) return false;
      changes = true;
      lowers ||= arg === "--bypass";
      planApprovalOff ||= arg === "--bypass" && name === CEREMONY_ENV.plan_approval;
    } else if (arg === "--message") {
      // The message the person asked in, which the setter itself proves.
      if (args[++index] === undefined) return false;
    } else if (arg === "--project-dir") {
      // The way back the engine prints names this project when it ran
      // elsewhere: the same folder by identity, however it is spelled.
      const dir = args[++index];
      if (dir === undefined || !sameDirectoryIdentity(resolve(dir), projectDir)) return false;
    } else if (!RECORDED_SWITCH_OPTIONS.has(arg)) {
      return false;
    }
  }
  return changes && (!lowers || personAskedSinceGate(projectDir, { planApprovalOff }));
}

// How a shell command line is read. Every harness keeps the POSIX reading
// unless its adapter says the command runs in PowerShell.
interface ShellDialect {
  // PowerShell's read-only cmdlets and Set-Location are real commands.
  powerShell: boolean;
  // Command words kept their backslashes. A path then names only the
  // installed engine: under the POSIX reading C:\x\cat.exe was never cat.
  pathsAsWritten: boolean;
  // aidlc.cmd and absolute paths to the installed launcher or active
  // executable name the engine, as they do on Windows.
  enginePaths: boolean;
  // A PowerShell cmdlet whose written paths the reader binds exactly.
  pathBoundWriter: (name: string) => boolean;
}

const POSIX_DIALECT: ShellDialect = {
  powerShell: false,
  pathsAsWritten: false,
  enginePaths: false,
  pathBoundWriter: () => false,
};

// A PowerShell stream redirect that writes no file: to $null, or into output.
const POWERSHELL_NULL_REDIRECT = /^(?:[1-6*]?>>?[ ]*\$null|[2-6*]>&1)(?=[ ;|]|$)/i;

// Reads a plain PowerShell command line: literal words, commands joined by ;
// or |, a leading & call operator, and redirects that write no file. Returns
// null for anything PowerShell would evaluate (variables, subexpressions,
// script blocks, splatting, comments) and for words Windows PowerShell 5.1
// hands a native program differently than written: it splits a bare -x.y at
// the dot, drops empty arguments, and does not escape embedded quotes or a
// trailing backslash. The rendering is the same commands as POSIX words.
// It is not the write-target reader: readPowerShell in
// review-freeze-command.ts reads every line for what it may write, while
// this reading admits only lines it can render exactly.
function plainPowerShell(
  command: string,
  pathBoundWriter: (name: string) => boolean = () => false,
): { commands: string[][]; starts: number[]; rendering: string } | null {
  // Controls, whitespace other than a space, and the typographic dashes and
  // quotes PowerShell reads as - and as quotes.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
  if (/[\x00-\x1f\x7f-\x9f\u2013-\u2015\u2018-\u201f]|[^\S ]/u.test(command)) return null;
  // A cmdlet is handed its words as written, never through a native command
  // line, so only a native program meets 5.1's splitting.
  const cmdlet = (name: string): boolean =>
    READ_ONLY_POWERSHELL_CMDLETS.has(name.toLowerCase()) || pathBoundWriter(name);
  const commands: string[][] = [];
  const joins: string[] = [];
  // Where each command starts in the line as written.
  const starts: number[] = [0];
  let words: string[] = [];
  let call = false;
  const finish = (): boolean => {
    if (words.length === 0) return false;
    if (
      !cmdlet(words[0]) &&
      words.slice(1).some((word) => word === "" || word.includes('"') || word.endsWith("\\"))
    ) return false;
    commands.push(words);
    words = [];
    call = false;
    return true;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === " ") {
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (command[i + 1] === "|" || !finish()) return null;
      joins.push(ch);
      i++;
      starts.push(i);
      continue;
    }
    const redirect = POWERSHELL_NULL_REDIRECT.exec(command.slice(i));
    if (redirect) {
      i += redirect[0].length;
      continue;
    }
    if (ch === "&") {
      if (call || words.length > 0 || command[i + 1] !== " ") return null;
      call = true;
      i++;
      continue;
    }
    const first = words.length === 0;
    let word: string;
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, i + 1);
      // Without &, a quoted first word is an expression, not a command.
      if (close < 0 || (first && !call)) return null;
      word = command.slice(i + 1, close);
      if (ch === '"' && /[$`]/.test(word)) return null;
      i = close + 1;
    } else {
      word = /^[^ ;|&'"]+/.exec(command.slice(i))?.[0] ?? "";
      if (
        /[`$@(){}#<>%^![\]]/.test(word) ||
        // A read-only cmdlet's list (Select-Object Name,Length) writes nothing.
        (word.includes(",") && (first || !READ_ONLY_POWERSHELL_CMDLETS.has(words[0].toLowerCase()))) ||
        /\\(?![A-Za-z0-9._-])/.test(word) ||
        /^-[^-].*\./.test(word) ||
        (first && !call && !/^[A-Za-z][A-Za-z0-9._:\\/-]*$/.test(word))
      ) return null;
      i += word.length;
    }
    // A quote or & inside a word escapes or joins beyond this reading.
    if (i < command.length && !" ;|".includes(command[i])) return null;
    if (first && (word === "" || word.includes("="))) return null;
    words.push(word);
  }
  if (!finish()) return null;
  const posixWord = (word: string): string =>
    /^[A-Za-z0-9._/:+,@%-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
  return {
    commands,
    starts,
    rendering: commands
      .map((command, index) =>
        `${index > 0 ? ` ${joins[index - 1]} ` : ""}${command.map(posixWord).join(" ")}`
      )
      .join(""),
  };
}

// The POSIX reading of a plain PowerShell command, where that reading runs
// the same commands with the same arguments. PowerShell runs each command's
// first word: a word the POSIX lexer reads as a wrapper, keyword or
// assignment would put a different program under review.
function powerShellReading(
  command: string,
  invocationsOf: (command: string) => Array<{
    args: string[]; executable?: string; launchers?: string[];
    dataDriven?: boolean; executableResolutionChanged?: boolean; ambiguous?: boolean;
  }>,
  pathBoundWriter: (name: string) => boolean,
): { rendering: string; starts: number[] } | null {
  const plain = plainPowerShell(command, pathBoundWriter);
  if (!plain) return null;
  const invocations = invocationsOf(plain.rendering);
  const faithful = invocations.length === plain.commands.length &&
    invocations.every((invocation, index) => {
      const [executable, ...args] = plain.commands[index];
      return !invocation.ambiguous && !invocation.launchers && !invocation.dataDriven &&
        !invocation.executableResolutionChanged && invocation.executable === executable &&
        invocation.args.length === args.length &&
        invocation.args.every((arg, at) => arg === args[at]);
    });
  return faithful ? { rendering: plain.rendering, starts: plain.starts } : null;
}

function sameFileIdentity(left: string, right: string): boolean {
  try {
    const actual = statSync(left, { bigint: true });
    const expected = statSync(right, { bigint: true });
    return actual.isFile() && expected.isFile() &&
      actual.ino !== 0n && actual.ino === expected.ino && actual.dev === expected.dev;
  } catch {
    return false;
  }
}

// The installed engine behind an absolute path: the aidlc command or the
// active executable, compared by file identity so short names, casing and
// links agree. Retained versions are not the engine `aidlc` runs.
function installedEngine(path: string): "launcher" | "executable" | null {
  if (!isAbsolute(path)) return null;
  try {
    const launcher = commandPath();
    if (sameFileIdentity(path, launcher)) {
      return launcher.toLowerCase().endsWith(".cmd") ? "launcher" : "executable";
    }
  } catch {
    // An unresolvable install root trusts no path.
  }
  try {
    const active = readActiveExecutable();
    if (active !== null && sameFileIdentity(path, active)) return "executable";
  } catch {
    // A damaged active pointer trusts no path.
  }
  return null;
}

// One command's options of a kind. `long` pairs each option with the shortest
// spelling that selects it: sort, file and git grep take a long option cut to
// any prefix that names only it; ripgrep and git's own `--output` take the
// whole name. `short` are its letters. `values` and `longValues` are the
// command's other options that take a value, by short letter and by long
// name, so a value is never read as an option (`rg --regexp --pre` searches
// for the text `--pre`).
interface OptionSpec {
  long: [option: string, shortest: string][];
  short: string;
  values: string;
  longValues: ReadonlySet<string>;
}

function optionGiven(options: OptionSpec, args: readonly string[]): boolean {
  for (let i = 0; i < args.length && args[i] !== "--"; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const spelled = arg.split("=", 1)[0];
      if (options.long.some(([option, shortest]) => option.startsWith(spelled) && spelled.startsWith(shortest))) return true;
      // Written apart from its value, the option takes the next word.
      if (spelled === arg && options.longValues.has(arg)) i++;
      continue;
    }
    if (!arg.startsWith("-")) continue;
    for (let at = 1; at < arg.length; at++) {
      if (options.short.includes(arg[at])) return true;
      if (options.values.includes(arg[at])) {
        // The value is the rest of this word, or the next word.
        if (at === arg.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

// The options through which a read command writes a file: sort's and git's
// output file, and the compiled magic file `file -C` leaves beside its source.
const SORT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--batch-size", "--buffer-size", "--field-separator", "--files0-from", "--key",
  "--parallel", "--random-source", "--sort", "--temporary-directory",
]);
const FILE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--exclude", "--exclude-quiet", "--files-from", "--magic-file", "--parameter", "--separator",
]);
const WRITING_OPTIONS = new Map<string, OptionSpec>([
  ["sort", { long: [["--output", "--o"]], short: "o", values: "kSTt", longValues: SORT_VALUE_OPTIONS }],
  ["file", { long: [["--compile", "--co"]], short: "C", values: "eFfmP", longValues: FILE_VALUE_OPTIONS }],
  ["git", { long: [["--output", "--output"]], short: "", values: "", longValues: new Set() }],
]);

// A file a command writes through an option or a second operand, which the
// lexer does not place among the write targets: it is a write all the same.
function writesThroughOption(name: string, args: readonly string[]): boolean {
  if (name === "uniq") return args.filter((arg) => !arg.startsWith("-")).length >= 2;
  const options = WRITING_OPTIONS.get(name);
  return options !== undefined && optionGiven(options, args);
}

// The options through which a read command starts another program: one the
// command line names (ripgrep's preprocessor and hostname command, sort's
// compression program) or one of the machine's decompressors (ripgrep and file
// looking inside compressed files).
const PROGRAM_STARTING_OPTIONS = new Map<string, OptionSpec>([
  ["rg", {
    long: [["--pre", "--pre"], ["--pre-glob", "--pre-glob"], ["--hostname-bin", "--hostname-bin"], ["--search-zip", "--search-zip"]],
    short: "z",
    values: RG_SHORT_VALUE_OPTIONS,
    longValues: RG_VALUE_OPTIONS,
  }],
  ["sort", { long: [["--compress-program", "--co"]], short: "", values: "kSTto", longValues: SORT_VALUE_OPTIONS }],
  ["file", {
    long: [["--uncompress-noreport", "--uncompress"]],
    short: "zZ",
    values: "eFfmP",
    longValues: FILE_VALUE_OPTIONS,
  }],
]);
// git grep opens the files it finds in the program this option names.
const GIT_GREP_PAGER: OptionSpec = {
  long: [["--open-files-in-pager", "--op"]],
  short: "O",
  values: "efABCm",
  longValues: new Set(["--after-context", "--before-context", "--context", "--max-count", "--max-depth", "--threads"]),
};

// The variables that hand a read command a program on its own command line:
// ripgrep's config file (its lines are options, the preprocessor among them),
// git's external diff program and the configuration that names one, and the
// input preprocessor of the less that answers to `more` on macOS.
const PROGRAM_STARTING_VARIABLES = new Map<string, RegExp>([
  ["rg", /^RIPGREP_CONFIG_PATH$/i],
  ["git", /^GIT_(?:EXTERNAL_DIFF|CONFIG_(?:COUNT|GLOBAL|SYSTEM|PARAMETERS))$/i],
  ["more", /^LESS(?:OPEN|CLOSE)$/i],
]);

// The settings through which git starts a program for one of its read
// subcommands: an external diff or a diff driver, a file-system monitor or a
// hook, a content filter, a signature checker, or another config file, which
// can name any of them. A pager is not among them: it never starts without a
// terminal.
const GIT_PROGRAM_SETTING =
  /^(?:diff\.external|diff\..+\.(?:command|textconv)|core\.(?:fsmonitor|hookspath)|hook\..+\.command|filter\..+\.(?:clean|smudge|process)|include\.path|includeif\..+\.path|gpg\.(?:.+\.)?program)$/i;

// One `-c` or `--config-env` setting (`name=value`, or `name=VARIABLE` whose
// value is not on the line) that hands git a program. The monitor setting is
// on, off or a program, and only the program counts.
function gitSettingNamesProgram(setting: string, valueOnLine: boolean): boolean {
  const equals = setting.indexOf("=");
  const key = equals === -1 ? setting : setting.slice(0, equals);
  if (!GIT_PROGRAM_SETTING.test(key)) return false;
  const onOrOff = equals === -1 || /^(?:true|false|yes|no|on|off|1|0|)$/i.test(setting.slice(equals + 1));
  return !(valueOnLine && key.toLowerCase() === "core.fsmonitor" && onOrOff);
}

// A read command that starts another program, through an option or through a
// variable set on its command line, is not a read: the lexer sees nothing of
// what that program does. For git this is one of its read subcommands handed a
// program through configuration on the command line (`-c`, `--config-env` or
// a variable), or `git grep` handed a pager; any other setting (`-c
// core.quotePath=false`) is a read. What the person's own git configuration or
// environment already names is theirs.
function startsProgram(name: string, args: readonly string[], variables: readonly string[] = []): boolean {
  const handed = PROGRAM_STARTING_VARIABLES.get(name);
  const handedProgram = handed !== undefined && variables.some((variable) => handed.test(variable));
  if (name === "git") {
    const at = gitSubcommandIndex(args);
    if (at === -1 || !READ_ONLY_GIT_SUBCOMMANDS.has(args[at])) return false;
    const own = args.slice(0, at);
    return handedProgram ||
      own.some((arg, i) =>
        (arg === "-c" && gitSettingNamesProgram(own[i + 1] ?? "", true)) ||
        (arg === "--config-env" && gitSettingNamesProgram(own[i + 1] ?? "", false)) ||
        (arg.startsWith("--config-env=") && gitSettingNamesProgram(arg.slice("--config-env=".length), false))
      ) ||
      (args[at] === "grep" && optionGiven(GIT_GREP_PAGER, args.slice(at + 1)));
  }
  const options = PROGRAM_STARTING_OPTIONS.get(name);
  return handedProgram || (options !== undefined && optionGiven(options, args));
}

// Where git's subcommand sits among its arguments, after git's own options and
// the values they take; -1 when the line names none.
function gitSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace"].includes(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return i;
  }
  return -1;
}

function gitSubcommand(args: readonly string[]): string | null {
  const at = gitSubcommandIndex(args);
  return at === -1 ? null : args[at];
}

// The native engine by name (`aidlc`, `aidlc.exe`) or, where the shell keeps
// Windows paths as written, by the installed launcher or active executable
// path. cmd.exe parses a .cmd launcher's arguments again, where these
// characters expand variables or start another command.
function isNativeEngine(name: string, args: readonly string[], enginePaths: boolean): boolean {
  const command = name.toLowerCase();
  if (command === "aidlc" || command === "aidlc.exe") return true;
  if (!enginePaths) return false;
  const engine = command === "aidlc.cmd" ? "launcher" : installedEngine(name);
  return engine === "executable" ||
    (engine === "launcher" && args.every((arg) => arg !== "" && !/["%&<>^|!\r\n]/.test(arg)));
}

// Where the commands of a line stand.
interface LineFolders {
  /** Where the line starts, once the moves it begins with are followed. */
  start: string;
  /** The folders a tool named by a relative path is asked from. */
  tools: readonly string[];
  /** The later moves on the line are followed, so none is held. */
  followed: boolean;
}

// The same line read once more, for one that names no file it writes and is held as
// it stands, so a line that runs as it stands is asked nothing more. Its later moves
// are followed where every one is certain. A tool named by a relative path counts
// only after a `cd` to the project (or back to the start), and is then asked from
// there and from every folder a reading names for the shell before that: where the
// line was typed, where its first moves lead, and the folder PowerShell takes Git
// Bash's `/c/x` for, on the drive the line stands on.
function followedFolders(
  projectDir: string,
  line: { whole: string; typedIn: string },
  command: string,
  start: string,
  shell: "posix" | "powershell",
): LineFolders {
  const moves = certainMoves(command, start, shell);
  if (moves === null) return { start, tools: [], followed: false };
  if (moves.length === 0) return { start, tools: [start], followed: false };
  const away = moves.filter((dir) => !sameDirectoryIdentity(dir, start));
  if (!away.every((dir) => sameDirectoryIdentity(dir, projectDir))) return { start, tools: [], followed: true };
  const roots = shellDirectoryRoots(line.whole, line.typedIn, shell);
  const named = [start, ...roots, ...roots.map((dir) => resolve(line.typedIn, dir.replace(/^[A-Za-z]:(?=[\\/])/, "")))];
  return { start, tools: away.length === 0 ? named : [projectDir, ...named], followed: true };
}

// The engine's own arguments when a shell invocation runs AI-DLC as installed:
// the native engine, or Bun running `aidlc.ts` or an `aidlc-<route>.ts` that is
// a real file under this harness's tools directory (no symlink, no wrapper, no
// data-driven argument, no changed executable resolution, no preloaded code).
// A per-tool script is read as its engine route (`aidlc-<route>.ts <args>` is
// `engine <route> <args>`), so one verb is never two commands. Null for any
// other program, which the shell reading judges.
function installedEngineArgs(
  projectDir: string,
  toolFolders: readonly string[],
  name: string,
  args: string[],
  unwrapped: boolean,
  enginePaths: boolean,
): string[] | null {
  if (!unwrapped) return null;
  if (isNativeEngine(name, args, enginePaths)) return args;
  if (!["bun", "bun.exe"].includes(name.toLowerCase()) && !isThisBun(name)) return null;
  if (
    args.some((arg) =>
      arg === "-r" || arg === "--require" || arg === "--preload" ||
      arg.startsWith("--require=") || arg.startsWith("--preload="))
  ) return null;
  // A copy launch's two Bun options read as the launch without them, when the
  // config file is the install's own: another file could preload code.
  const options = bunLaunchOptionWords(args, 0);
  if (options > 0 && !isTrustedToolFile(projectDir, toolFolders, args[0].slice("--config=".length))) return null;
  const scriptIndex = options + (args[options] === "run" ? 1 : 0);
  const script = args[scriptIndex];
  if (!script || script.startsWith("-") || !isTrustedToolFile(projectDir, toolFolders, script)) return null;
  const stem = basename(resolve(script));
  const toolArgs = args.slice(scriptIndex + 1);
  if (stem === "aidlc.ts") return toolArgs;
  const route = /^aidlc-([A-Za-z0-9._-]+)\.ts$/.exec(stem)?.[1];
  return route ? ["engine", route, ...toolArgs] : null;
}

// The team's own checkout works `unit` itself: team work, and no Unit claim of
// its own keeps it to another Unit (validateLiveUnitScope owns where a Unit's
// work runs).
function teamCheckoutWorksUnit(projectDir: string, state: string, unit: string): boolean {
  if (!isTeamUnitOwnership(state)) return false;
  try {
    return validateLiveUnitScope(projectDir, unit) === null;
  } catch {
    return false;
  }
}

function isSelectedGuardRestartContinuation(
  projectDir: string,
  cwd: string,
  command: string,
  state: string,
  marker: ActiveDirectiveMarker | null,
): boolean {
  const continuation = parseGuardRestartContinuationCommand(command, { harnessDir: harnessDir() });
  // The source spelling names a script: it must be the installed tool itself,
  // and a copy launch's config file the install's own. The words as a shell
  // reads them, so Copilot's tree's config argument in double quotes is the
  // same word; a line that reader gives up on (an unquoted backslash, as an
  // agent on Windows may type) is read as it always was.
  const words = parseLiteralShellInvocation(command)?.argv ?? command.split(" ");
  const options = bunLaunchOptionWords(words, 1);
  const script = words[1 + options] ?? "";
  if (
    continuation === null ||
    (options > 0 && !isTrustedToolFile(projectDir, [cwd], words[1].slice("--config=".length))) ||
    (command.startsWith("bun ") && !isTrustedToolFile(projectDir, [cwd], script)) ||
    marker?.version !== 2 ||
    marker.kind !== "ask" ||
    marker.ask_type !== GUARD_RECOVERY_ASK_TYPE ||
    marker.state_present !== true ||
    marker.needs_rehydrate !== false ||
    // An issued ask becomes consumed only when its human selection is recorded.
    marker.delivery !== "consumed" ||
    marker.guard_recovery_response?.status !== "ready" ||
    marker.guard_recovery_response.feedback_sha256 !== undefined
  ) return false;

  const selected = marker.remedies?.filter(
    (remedy) => remedy.op === marker.guard_recovery_response?.selected_op,
  ) ?? [];
  if (
    selected.length !== 1 ||
    selected[0].interaction !== "command" ||
    !sameGuardOperation(selected[0].operation, continuation.operation) ||
    !guardOperationMatchesRemedy(
      continuation.operation, selected[0].op, marker.stage, marker.unit,
    ) ||
    continuation.scope !== getField(state, "Scope")
  ) return false;

  const scope = loadScopeMapping()[continuation.scope];
  if (!scope) return false;
  const graph = loadStageGraph();
  const target = continuation.operation.stage;
  const current = getField(state, "Current Stage");
  const targetIndex = graph.findIndex((stage) => stage.slug === target);
  const currentIndex = graph.findIndex((stage) => stage.slug === current);
  const block = continuation.direction === "reopen" ? unitMajorConstructionStageSlugs(continuation.scope, state, true) : [];
  const claimed = continuation.direction === "reopen" ? readApplicableTeamUnitScopeStamp(projectDir, state)?.unit : undefined;
  // The team's own checkout keeps Current Stage on the first of a Unit's stages
  // while its walk takes the Unit through them, so a reopen of a later one is
  // that Unit's own step there, not a move ahead.
  const worksUnit = continuation.direction === "reopen" && claimed === undefined &&
    typeof marker.unit === "string" && teamCheckoutWorksUnit(projectDir, state, marker.unit);
  if (
    targetIndex < 0 || currentIndex < 0 ||
    (targetIndex > currentIndex && !(worksUnit && block.includes(current ?? ""))) ||
    graph[targetIndex].phase === "initialization"
  ) return false;
  const checkboxes = parseCheckboxes(state);
  if (
    checkboxes.filter((entry) => entry.slug === target).length !== 1 ||
    checkboxes.filter((entry) => entry.slug === current).length !== 1 ||
    (parseStateStageSuffixes(state).get(target) ?? scope.stages[target]) !== "EXECUTE"
  ) return false;

  // A checkout scoped to a team Unit, and the team's own checkout that works
  // that Unit itself, restart the Unit's step with the Unit's own reopen, the
  // one jump either makes for it: for the Unit the question was about, over the
  // stage and every later per-Unit stage.
  if (continuation.direction === "reopen") {
    const unit = claimed ?? (worksUnit ? marker.unit : undefined);
    return marker.unit !== undefined &&
      continuation.unit === marker.unit &&
      unit !== undefined &&
      claimedCheckoutReopens(unit, block, target, marker.unit) &&
      continuation.stages?.join(",") === block.slice(block.indexOf(target)).join(",");
  }

  // Match aidlc-jump resolve's graph-order calculation, not the caller's
  // claimed direction. A selection cannot turn a forward move into a reset.
  return continuation.direction === (targetIndex === currentIndex ? "redo" : "backward");
}

// What AI-DLC's own command still waits on in the step at hand: whether a jump
// is the person's move (jumpIsPersonsMove).
interface EngineCommandContext {
  jumpAdmitted: (jump: JumpCommand) => boolean;
}

// The jump tool's verb (`execute` or `reopen`), its `--target`, a reopen's
// `--units` and `--via`, and every argument after `jump`, verb first.
interface JumpCommand {
  verb: string;
  target: string | undefined;
  units: string | undefined;
  via: string | undefined;
  direction: string | undefined;
  args: readonly string[];
}

const NO_ENGINE_CONTEXT: EngineCommandContext = { jumpAdmitted: () => false };

// Whether the engine's last step leaves the jump to the person's turn: true
// when it does; when a superseded step holds back a `jump execute` or a `jump
// reopen` to a stage that is an identifier, the `next --stage` its one
// exception admits the jump after; else false. A superseded step waits for a
// fresh `next`, with one exception: Copilot's settle supersedes the step after
// every print, the jump print `next --stage` gives at Code Generation included
// (elsewhere it makes the jump itself), so a `jump execute` to the
// stage the state-bound step's settled claim asked for with `next --stage`, on
// the state as it is now, is the agent carrying that print out, and so is the
// `jump reopen` it prints for a unit-major walk: one Unit's (with `--unit`,
// that Unit's only), every reached Unit's after `--every-unit`, and the
// person's change (`--via change`) only after `--change`. A picked restart's own `next` is not (its claim carries the
// pick, and the settle keeps the question only for its exact `jump execute`
// print), but for the one Unit's own reopen of that stage its print named; a
// `next --stage` carrying anything else, a stage that is no identifier, and a
// step with no settled claim (a compaction, a status sync) fall to the wait.
// At its Code Generation recovery question, a restart the question offers runs
// only as the person's pick of it (isSelectedGuardRestartContinuation), bound
// to the state it was picked at (its `jump execute`, or on team work, in a
// checkout that claimed a Unit or the team's own checkout that works it, that
// Unit's own `jump reopen`); the solo walk's Unit reopen
// it offers (reopen-unit-step) has no pick path, so it stays refused while this
// question is the published step, picked or not; and right after they
// picked one of its choices exactly (the hook's record on the current step)
// another jump goes against that pick. Any other jump is their own move. The
// report that opens the gate moves the state and writes no
// step, so the step the person answers there is the one the engine issued last
// (readIssuedDirectiveMarker); whether their turn still stands is
// personTurnStands's (no decision after it, so the approval they just gave
// never also reopens what it approved). With no step on record there is
// nothing to wait for.
// Parked work's last step is the park, which no issued step outlives; finished
// work's is the finish, and no step issued before or after it holds a jump back.
function lastStepAdmitsPersonsMoves(projectDir: string, jump: JumpCommand, finished: boolean): boolean | EngineInvocation {
  try {
    const state = readFileSync(stateFilePath(projectDir), "utf-8");
    if (finished || (getField(state, "Parked") ?? "").trim().length > 0) return true;
    const current = readActiveDirectiveMarker(projectDir, state);
    const marker = current ?? readIssuedDirectiveMarker(projectDir);
    if (marker === null) return true;
    if (marker.delivery === "superseded") {
      const attempt = current?.active_attempt;
      // The same exception's other case: the jump a settled print named as its
      // own step (noteNamedJump), run as named on the state it was named on, is
      // the agent carrying that print out. After a claim that carried the
      // person's picked restart (GitHub Copilot's), only one Unit's own reopen
      // of the stage its `next --stage` named: that print is their pick.
      if (
        attempt?.status === "settled" && current?.kind === "print" &&
        attempt.named_jump_sha256 === jumpClaimSha256(jump.args) &&
        attempt.named_jump_state_sha256 === stateDigest(state) &&
        (attempt.guard_recovery_selection_sha256 === undefined ||
          (jump.verb === "reopen" && jump.via !== "change" && jump.target !== undefined &&
            jump.units?.split(",").length === 1 && attempt.command_sha256 === nextStageClaimSha256(jump.target)))
      ) return true;
      const target = jump.target;
      // The `next --stage` forms that print this reopen: for one Unit, plain
      // or naming it; for any number, for every Unit; each with `--change`
      // exactly when the reopen is the person's change. The way on is the form
      // that names its Units.
      const units = jump.verb === "reopen" ? jump.units?.split(",") ?? [] : [];
      if (target === undefined || (jump.verb !== "execute" && units.length === 0)) return false;
      const change = jump.via === "change";
      const one = units.length === 1 ? units[0] : undefined;
      const named: NextStageUnits = jump.verb === "execute" ? {} : one === undefined ? { everyUnit: true, change } : { unit: one, change };
      const forms: NextStageUnits[] = jump.verb === "execute"
        ? [{}]
        : [...(one === undefined ? [] : change ? [named] : [{}, named]), { everyUnit: true, change }];
      const wayOn = nextStageInvocation(target, named);
      const claims = forms.map((form) => nextStageClaimSha256(target, form));
      if (wayOn === null || claims.includes(null)) return false;
      return (attempt?.status === "settled" &&
        attempt.command_kind === "next" && claims.includes(attempt.command_sha256) &&
        attempt.guard_recovery_selection_sha256 === undefined &&
        attempt.issued_state_sha256 === stateDigest(state)) || wayOn;
    }
    if (marker.kind !== "ask" || marker.ask_type !== GUARD_RECOVERY_ASK_TYPE) return true;
    const reply = current?.guard_recovery_response;
    return jump.target !== undefined &&
      !(marker.remedies ?? []).some(({ operation }) =>
        (operation?.kind === "restart-stage" || operation?.kind === "reopen-unit") && operation.stage === jump.target) &&
      !(reply?.picked_by === "person" && reply.selected_op && reply.feedback_sha256 === undefined);
  } catch {
    return false;
  }
}

// A jump is the person's move: the restart they picked at the engine's recovery
// question, or one they asked for since the last decision that the last step
// does not hold back (lastStepAdmitsPersonsMoves). The jump tool checks
// neither. One they asked for that a superseded step holds back gets, on
// Copilot, the operation that lets it through, for the refusal to name: only
// Copilot's adapter writes the settled claim that exception reads, and on every
// other harness a fresh `next` delivers the step, so `next` stays their way on.
// The harness name says which, never the step's attempt: freshActiveDirectiveMarker
// gives every harness a settled attempt, so a Claude Code step can carry one.
// On finished work (`finished`, read as the human-turn hook reads it) their
// words are kept beside the record, and personTurnStands reads them there: a
// redo of Code Generation after work finished at it, which `next --stage`
// leaves to this door, is theirs once they asked. Their word from other work
// counts here too (broughtHere): "go back to it" said in the chat of a team's
// finished build, whose take then moved the chat onto the build it named.
function jumpIsPersonsMove(
  projectDir: string,
  cwd: string,
  command: unknown,
  state: string,
  marker: ActiveDirectiveMarker | null,
  jump: JumpCommand,
  finished: boolean,
): boolean | EngineInvocation {
  if (typeof command === "string" && isSelectedGuardRestartContinuation(projectDir, cwd, command, state, marker)) return true;
  if (!personTurnStands(projectDir, "plain", { requests: true, broughtHere: true })) return false;
  const last = lastStepAdmitsPersonsMoves(projectDir, jump, finished);
  return typeof last === "boolean" || runtimeHarnessName(projectDir) === "copilot" ? last : false;
}

// The jump `next` names back to a stage on the plan the work has passed and
// not run (owedJumpBack, the check `next` prints it from): Reverse Engineering
// the person put back behind the cursor, or a stage they added after the work
// had just passed over it. It is their own change carried out, leaving Code
// Generation before anything of it is written, so it waits for no further turn
// of theirs.
function jumpNextNamesBack(projectDir: string, state: string, jump: JumpCommand): boolean {
  if (jump.verb !== "execute" || jump.target === undefined) return false;
  try {
    const owed = owedJumpBack(state, projectDir);
    return owed !== null && owed.target === jump.target && owed.direction === jump.direction;
  } catch {
    return false;
  }
}

// The last value given for a flag, as `--flag value` or `--flag=value`.
function lastFlag(args: readonly string[], name: string): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name) value = args[index + 1];
    else if (args[index].startsWith(`${name}=`)) value = args[index].slice(name.length + 1);
  }
  return value;
}

// The config setup tool's own arguments (its section first), in either spelling
// that runs it: `config ...` or its script, `aidlc-init.ts`, which drops a
// leading `config` or `init` itself. Null for every other command, and for
// `config set|get|list`, the per-work setter's verbs.
const CONFIG_SETTER_VERBS = new Set(["set", "get", "list"]);

function configToolArgs(engineArgs: readonly string[]): readonly string[] | null {
  const rest = engineArgs[0] === "config"
    ? engineArgs.slice(1)
    : engineArgs[0] === "engine" && engineArgs[1] === "init"
      ? (engineArgs[2] === "config" || engineArgs[2] === "init" ? engineArgs.slice(3) : engineArgs.slice(2))
      : null;
  return rest === null || CONFIG_SETTER_VERBS.has(rest[0] ?? "") ? null : rest;
}

// Two config forms keep a condition, because the config tool has no other owner
// for them. A release fetched or applied replaces the engine itself: `--download`,
// `--release-base-url`, `--ca-bundle`, `--from` outside `config models`, or a
// setup run with no section (other than `--help` and `--statusline`). Kiro's
// Workflows on, the sensor timeout, which plugins are on and `config project
// --reset` can take a check away or change the stations. Each passes once a
// person has asked since the last decision (their "update AI-DLC" is that), and
// never on an unattended run.
const RELEASE_FLAGS = new Set(["--download", "--release-base-url", "--ca-bundle"]);

function configToolAdmitted(projectDir: string, rest: readonly string[]): boolean {
  const names = rest.map((arg) => (arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg));
  const valueAt = (index: number): string | undefined =>
    rest[index].includes("=") ? rest[index].slice(rest[index].indexOf("=") + 1) : rest[index + 1];
  const section = rest[0] ?? "";
  const sectioned = (CONFIG_SECTIONS as readonly string[]).includes(section);
  const release = (!sectioned && !names.includes("--help") && !names.includes("--statusline")) ||
    names.some((name) => RELEASE_FLAGS.has(name)) || (section !== "models" && names.includes("--from"));
  const lowers = release ||
    names.some((name, index) => (name === "--kiro-workflows" || name === "--kiro-cli-workflows") && valueAt(index) !== "off") ||
    names.includes("--sensor-timeout-ms") || names.includes("--plugins") ||
    (section === "project" && names.includes("--reset"));
  return !lowers || personAskedSinceGate(projectDir);
}

// What follows `next` in the engine's own arguments (`next` or `orchestrate
// next`, `engine` in front or not); null for any other command.
function nextArguments(engineArgs: readonly string[]): readonly string[] | null {
  const args = engineArgs[0] === "engine" ? engineArgs.slice(1) : engineArgs;
  return args[0] === "next" ? args.slice(1) : args[0] === "orchestrate" && args[1] === "next" ? args.slice(2) : null;
}

// What this guard still asks of AI-DLC's own command: a recorded switch that
// turns a check off (`--bypass <switch>`, in any spelling) passes only once a
// person has asked since the last decision, because its setter never refuses
// and the next tool call would pass under the switch. As `config flags` it is
// judged whole (recordedSwitchChangeAdmitted); the config tool's two forms above
// keep theirs. One more has no other owner: a jump (the jump tool checks no pick
// and no person) waits for the person's move (jumpIsPersonsMove), unless it is
// the one `next` names back to a stage the work passed and has not run
// (jumpNextNamesBack). Every other engine command is the engine's to judge, a
// Code Generation completion included: `report` and `unit complete` hold it
// while its plan waits.
function engineCommandAdmitted(
  projectDir: string,
  engineArgs: readonly string[],
  context: EngineCommandContext = NO_ENGINE_CONTEXT,
): boolean {
  const configArgs = configToolArgs(engineArgs);
  if (configArgs !== null && !configToolAdmitted(projectDir, configArgs)) return false;
  const args = configArgs !== null ? ["config", ...configArgs] : engineArgs[0] === "engine" ? engineArgs.slice(1) : engineArgs;
  if (args[0] === "jump" && (args[1] === "execute" || args[1] === "reopen") && !context.jumpAdmitted({ verb: args[1], target: lastFlag(args, "--target"), units: lastFlag(args, "--units"), via: lastFlag(args, "--via"), direction: lastFlag(args, "--direction"), args: args.slice(1) })) return false;
  // `next` takes no `--bypass`: on its line the token is one of the person's
  // words ("add a --bypass option"), never a check turned off, as the engine's
  // own reading says (nextLineFlags). Every other command is read whole, as its
  // tool reads it.
  const after = nextArguments(args);
  const switches = after !== null ? nextLineFlags(after).map((flag) => flag.token) : args;
  if (!switches.some((arg) => arg === "--bypass" || arg.startsWith("--bypass="))) return true;
  if (args[0] === "config" && args[1] === "flags") return recordedSwitchChangeAdmitted(projectDir, args);
  return personAskedSinceGate(projectDir);
}

// The Bun binary running this hook, named by absolute path. Compared by file
// identity, so Windows spellings of the same file agree: backslashes or
// forward slashes, drive-letter and other case, and `bun` for `bun.exe` (which
// Windows resolves the same way). Any other file, even another Bun, is not it.
function isThisBun(name: string): boolean {
  if (!isAbsolute(name)) return false;
  const candidates = process.platform === "win32" && !/\.exe$/i.test(name)
    ? [name, `${name}.exe`]
    : [name];
  return candidates.some((candidate) => {
    if (sameFileIdentity(candidate, process.execPath)) return true;
    try {
      const actual = realpathSync(candidate);
      const expected = realpathSync(process.execPath);
      return process.platform === "win32"
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected;
    } catch {
      return false;
    }
  });
}

// The script is the installed tool. A relative path is asked from each folder the
// line can stand in: it is the installed tool from one of them, and from each
// other one that or no file, so no copy of the tools runs in its place. A `..`
// goes up from where a link leads, which the name of a folder does not show, so
// such a path is asked only where the line stands in one folder.
function isTrustedToolFile(projectDir: string, folders: readonly string[], script: string): boolean {
  if (!script || (folders.length > 1 && !isAbsolute(script) && script.split(/[\\/]+/).includes(".."))) return false;
  const readings = isAbsolute(script) ? [resolve(script)] : folders.map((folder) => resolve(folder, script));
  const installed = readings.map((path) => isInstalledTool(projectDir, path));
  return installed.includes(true) && readings.every((path, index) => installed[index] || !existsSync(path));
}

// A real file in this harness's installed tools directory, with no symlink
// anywhere in its path, so the installed tool is what runs.
function isInstalledTool(projectDir: string, written: string): boolean {
  const projectLexical = resolve(projectDir);
  const trustedToolsDir = resolve(projectLexical, harnessDir(), "tools");
  // One folder has several spellings (another case on Windows, an 8.3 short
  // name, a linked parent), so the folder itself decides, and the checks below
  // read the installed spelling. A distinct case-sensitive folder or a copy of
  // the tools elsewhere does not inherit the installed tool's authority.
  if (dirname(written) !== trustedToolsDir && !sameDirectoryIdentity(dirname(written), trustedToolsDir)) return false;
  const absolute = join(trustedToolsDir, basename(written));
  try {
    const projectReal = realpathSync(projectLexical);
    assertNoSymlinkInChainOrThrow(
      projectReal,
      relative(projectLexical, absolute),
    );
    return lstatSync(absolute).isFile() && !lstatSync(absolute).isSymbolicLink();
  } catch {
    return false;
  }
}

function shellInvocationNeedsApproval(
  projectDir: string,
  folders: LineFolders,
  invocation: {
    name: string;
    args: string[];
    executable?: string;
    launchers?: string[];
    dataDriven?: boolean;
    executableResolutionChanged?: boolean;
  },
  hasConcreteTargets: boolean,
  rawCommand: string,
  dialect: ShellDialect = POSIX_DIALECT,
  context: EngineCommandContext = NO_ENGINE_CONTEXT,
): boolean {
  const name = normalizedCommandName(invocation.name);
  const executable = invocation.executable ?? invocation.name;
  const unwrapped = (invocation.launchers?.length ?? 0) === 0 &&
    !invocation.dataDriven && !invocation.executableResolutionChanged;
  // A path to a program keeps its backslashes only under PowerShell; such a
  // path names the installed engine or nothing this guard reads.
  if (
    dialect.pathsAsWritten && /[\\/]/.test(executable) &&
    !(unwrapped && isNativeEngine(executable, invocation.args, true) &&
      engineCommandAdmitted(projectDir, invocation.args, context))
  ) return true;
  if (name === "cd" || (dialect.powerShell && POWERSHELL_SET_LOCATION.has(name))) {
    // The shared lexer is intentionally not a full Bash parser. Do not grant
    // this exception where its whitespace/continuation decoding differs.
    if (/[^\S \t\n]/u.test(rawCommand) || rawCommand.includes("\\\n")) return true;
    if (folders.followed) return false;
    // A literal, absolute return to the current directory changes no execution
    // context. Keep every other cwd change, wrapper and dynamic operand opaque.
    const args = invocation.args[0] === "--" ||
        (dialect.powerShell && /^-(?:literal)?path$/i.test(invocation.args[0] ?? ""))
      ? invocation.args.slice(1)
      : invocation.args;
    const target = args[0];
    const direct = unwrapped && (dialect.powerShell
      ? ["cd", ...POWERSHELL_SET_LOCATION].includes(executable.toLowerCase())
      : executable === "cd");
    if (!direct || args.length !== 1 || !target || !isAbsolute(target) ||
      ["*", "?", "[", "]", "{", "}"].some((part) => target.includes(part)) ||
      target.split(/[\\/]+/).some((part) => part === "." || part === "..")) return true;
    const current = resolve(folders.start);
    const destination = resolve(target);
    // The same folder however it is spelled (see isTrustedToolFile).
    return !sameDirectoryIdentity(current, destination);
  }
  if (dialect.powerShell && READ_ONLY_POWERSHELL_CMDLETS.has(name)) {
    // A path, extension or wrapper would name some other program.
    return executable.toLowerCase() !== name || !unwrapped;
  }
  // A cmdlet whose written paths are bound as PowerShell binds them writes
  // only what the targets show, as a tracked mutator does.
  if (dialect.powerShell && dialect.pathBoundWriter(name)) {
    return executable.toLowerCase() !== name || !unwrapped || !hasConcreteTargets;
  }
  if (startsProgram(name, invocation.args) || writesThroughOption(name, invocation.args)) return true;
  if (READ_ONLY_SHELL_COMMANDS.has(name)) return false;
  if (name === "git") {
    const subcommand = gitSubcommand(invocation.args);
    if (subcommand === "branch") {
      return !invocation.args.includes("--show-current");
    }
    return subcommand === null || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
  }
  // AI-DLC's own command, run as installed and unwrapped: the engine judges its
  // own verbs (generation start, a gate approval, a receipt), so this guard does
  // not, except for the conditions owned by engineCommandAdmitted.
  const engineArgs = installedEngineArgs(projectDir, folders.tools, executable, invocation.args, unwrapped, dialect.enginePaths);
  if (engineArgs !== null) return !engineCommandAdmitted(projectDir, engineArgs, context);
  if (
    TRACKED_SHELL_MUTATORS.has(name) &&
    hasConcreteTargets &&
    !invocation.args.some((arg) => /[$`*?]/.test(arg))
  ) {
    return false;
  }
  return true;
}

// A command word that is itself an expansion (`$x`, `"$A"`, `${cmd:-aidlc}`,
// `$(...)`, a backtick), or a program that runs text the lexer does not read
// (the interpreters, a runtime given its program inline): in a dynamic command
// that names aidlc, it may run AI-DLC's command from a variable.
function runsHiddenCommand(invocation: { name: string; args: string[]; executable?: string }): boolean {
  const word = invocation.executable ?? invocation.name;
  const program = normalizedCommandName(word);
  return /^[$`]/.test(word) || SHELL_INTERPRETERS.has(program) ||
    (INLINE_CODE_RUNTIMES.has(program) && invocation.args.some((arg) => INLINE_CODE_FLAGS.has(arg)));
}

function shellUsesDynamicEvaluation(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === "`" || ch === "$") return true;
    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") {
      return true;
    }
  }
  return false;
}

// Codex's apply_patch, run by its own name or as its binary's patch mode with
// the patch written in the command: its writes are its patch's, which the shell
// reading names (shellWriteTargets). The patch mode given an operand the patch
// reader finds no file in is read as any program is.
function isPatchCall(
  invocation: { name: string; args: string[]; executable?: string; launchers?: string[]; dataDriven?: boolean },
  cwd: string,
): boolean {
  if (invocation.launchers?.length || invocation.dataDriven) return false;
  return (codexPatchMode(invocation) &&
    invocation.args.slice(1).some((arg) => shellPatchPaths(arg, cwd).length > 0)) ||
    ((invocation.name === "apply_patch" || invocation.name === "applypatch") &&
      (invocation.executable ?? invocation.name) === invocation.name);
}

async function mutationIntent(
  projectDir: string,
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
  powerShellHint = false,
  context: EngineCommandContext = NO_ENGINE_CONTEXT,
  readHeredocs = true,
): Promise<MutationIntent> {
  let targets: string[] = [];
  let opaqueShell = false;
  let shellCommand: string | null = null;
  let readable = true;
  let engineRefused = false;
  let hidesEngine = false;
  let engineAlone = false;
  let engineForm = false;
  let engineNamed = false;
  let unnamedWrite = false;
  let ownNext: EngineInvocation | undefined;
  let patchUnseen = false;
  if (toolName === "Bash") {
    const command = toolInput?.command;
    if (typeof command !== "string") {
      return { targets: [], opaqueShell: false, shellCommand: null };
    }
    shellCommand = command;
    const {
      leadingDirectoryChange,
      shellCommandAltersExecutableResolution,
      shellCommandInvocationDetails,
      shellCommandVariables,
      powerShellPathBoundWriter,
      heredocReading,
      shellPatchTargets,
      shellWriteTargets,
      unseenPatch,
    } = await import("./aidlc-review-freeze.ts");
    // PowerShell has no heredoc; its line is read as written.
    const reading = powerShellHint || !readHeredocs ? null : heredocReading(command);
    const read = reading?.text ?? command;
    // A command the adapter ran in PowerShell is read as PowerShell when it is
    // plain. Anything else, and every unhinted command, keeps the POSIX
    // reading: Bash drops the backslashes a Windows path is written with.
    // An unhinted shell may not be PowerShell, so it never gets the cmdlets
    // or Set-Location.
    const powerShellLine = powerShellHint
      ? powerShellReading(command, shellCommandInvocationDetails, powerShellPathBoundWriter)
      : null;
    const powerShellCommand = powerShellLine?.rendering ?? null;
    const dialect: ShellDialect = {
      powerShell: powerShellCommand !== null,
      pathsAsWritten: powerShellCommand !== null,
      enginePaths: powerShellCommand !== null || process.platform === "win32",
      pathBoundWriter: powerShellCommand !== null ? powerShellPathBoundWriter : () => false,
    };
    // `cd <folder> && <command>` runs <command> from <folder>, so it is read
    // from there, each time the line starts by moving to a folder the reader
    // is certain of. A later move is not: what the line writes is read from every
    // folder it names (shellDirectoryRoots), and the move stays opaque
    // (shellInvocationNeedsApproval) unless followedFolders follows it.
    const whole = powerShellCommand ?? read;
    let analysed = whole;
    let from = cwd;
    const shell = dialect.powerShell ? "powershell" : "posix";
    let moves = 0;
    for (let move = leadingDirectoryChange(analysed, from, shell); move !== null;
      move = leadingDirectoryChange(analysed, from, shell)) {
      ({ dir: from, rest: analysed } = move);
      moves++;
    }
    // A line read as PowerShell writes what PowerShell binds: a cmdlet's named
    // values (New-Item -ItemType Directory) are not paths, and a \ separates
    // a path on every host. Each move above was one of its commands.
    const targetWords: string[] = [];
    // Every word a POSIX line writes to, those no target could be read from too.
    const posixWords: string[] = [];
    targets = powerShellLine
      ? shellWriteTargets(command.slice(powerShellLine.starts[moves]), from, targetWords, "powershell")
      : [
        ...shellWriteTargets(analysed, from, posixWords),
        // The patches the reading blanked, read from the command as written.
        ...(reading ? shellPatchTargets(command.slice(command.length - analysed.length), from) : []),
      ];
    // A PowerShell wildcard in a bound path names files the reading cannot
    // list, and the reading drops it from the targets.
    const wildcardTargets = targetWords.some((word) => /[*?[\]]/.test(word));
    unnamedWrite = wildcardTargets || posixWords.some((word) => /[$`*?]/.test(word));
    const namesWrite = targets.length + targetWords.length + posixWords.length > 0;
    const concreteTargets = targets.length > 0 && !wildcardTargets;
    const invocations = shellCommandInvocationDetails(analysed);
    // An apply_patch whose patch the command holds writes what its patch names;
    // one fed its patch later, or a heredoc the reading kept, writes what
    // nobody has read.
    // Read from the walk's text even where the rest of the line is read as before.
    const walked = powerShellLine ? null : reading ?? heredocReading(command);
    const unseen = walked === null ? null : unseenPatch(walked.text, walked.patches.length);
    patchUnseen = unseen === "bare";
    const dynamic =
      shellUsesDynamicEvaluation(analysed) ||
      shellCommandAltersExecutableResolution(analysed);
    const handedProgram = shellCommandVariables(analysed).some(({ invocation, variables }) =>
      startsProgram(normalizedCommandName(invocation.executable ?? invocation.name), invocation.args, variables));
    const heldFrom = (at: LineFolders) =>
      invocations.filter((invocation) =>
        !isPatchCall(invocation, from) &&
        shellInvocationNeedsApproval(projectDir, at, invocation, concreteTargets, analysed, dialect, context));
    let folders: LineFolders = { start: from, tools: [from], followed: false };
    let held = heldFrom(folders);
    if (!namesWrite && held.length > 0) {
      folders = followedFolders(projectDir, { whole, typedIn: cwd }, analysed, from, shell);
      held = heldFrom(folders);
    }
    opaqueShell = dynamic || unseen !== null || handedProgram || held.length > 0;
    // Codex's patch mode on a line read only in part: a quote inside its patch
    // can turn the reading over, so the patch is one nobody has read.
    patchUnseen ||= opaqueShell && invocations.some(codexPatchMode);
    // The rest of a line it cannot read is read as before, its heredoc too.
    if (opaqueShell && read !== command) {
      return mutationIntent(projectDir, toolName, toolInput, cwd, powerShellHint, context, false);
    }
    // An escaped operator (`\>`, `\&`; inside quotes it is text) is read as the
    // lexer decodes it, which is not trusted here; a variable, substitution or
    // backtick (`dynamic`) can hide a command or a write target, and a shell
    // script run by name, or a program a read command starts through an option or
    // a variable on its line, hides commands the lexer never sees.
    readable = !dynamic && !/[^\S \t\n]/u.test(read) && !read.includes("\\\n") && !escapesOperator(read) &&
      !(powerShellHint && powerShellCommand === null) && !wildcardTargets && unseen === null && !handedProgram &&
      !invocations.some((invocation) => {
        const program = normalizedCommandName(invocation.executable ?? invocation.name);
        return SHELL_INTERPRETERS.has(program) || writesThroughOption(program, invocation.args) ||
          startsProgram(program, invocation.args) ||
          /\.(?:ps1|sh|bash|zsh|ksh|cmd|bat)$/.test(program) ||
          (INLINE_CODE_RUNTIMES.has(program) && invocation.args.some((arg) => INLINE_CODE_FLAGS.has(arg)));
      });
    // A command that names AI-DLC and that the shell reading refused: an
    // untrusted spelling (a retained version, a copy of the tools outside the
    // trusted folder, a shim), a wrapper, a tool script named by a relative path
    // after a `cd` to another folder than the project, a command engineCommandAdmitted
    // refuses, or one beside a held command on a line that names a file it
    // writes, is not read whole or sets where commands are looked for. The passes
    // below for a command that writes nothing never admit it: it lives or dies by
    // the shell reading. On a line that names no file it writes, AI-DLC's command
    // is judged for itself: another command there that is held never marks it.
    const nativeName = (invocation: { name: string; executable?: string }): boolean =>
      normalizedCommandName(invocation.executable ?? invocation.name).replace(/\.(?:cmd|ps1)$/, "") === "aidlc";
    const toolPath = (invocation: { args: string[] }): boolean =>
      invocation.args.some((arg) => /^aidlc(?:-[A-Za-z0-9._-]+)?\.ts$/.test(basename(arg)));
    engineNamed = invocations.some((invocation) => nativeName(invocation) ||
      (normalizedCommandName(invocation.executable ?? invocation.name) === "bun" && toolPath(invocation)));
    const looksLikeEngine = invocations.some((invocation) => nativeName(invocation) || toolPath(invocation)) ||
      (dynamic && (ENGINE_WORD.test(analysed) || (/\baidlc\b/i.test(analysed) && invocations.some(runsHiddenCommand))));
    engineRefused = held.some((invocation) => nativeName(invocation) || toolPath(invocation)) ||
      (looksLikeEngine && opaqueShell && (namesWrite || !readable || exportsExecutableResolution(analysed)));
    // Refused as the line's one command, read whole: what holds it is the
    // command's own condition, not a pipe or a second command beside it.
    engineAlone = engineRefused && !dynamic && invocations.length === 1;
    engineForm = engineRefused && !invocations.some((invocation) => {
      const engineArgs = installedEngineArgs(
        projectDir, folders.tools, invocation.executable ?? invocation.name, invocation.args, true, dialect.enginePaths,
      );
      return engineArgs !== null && !engineCommandAdmitted(projectDir, engineArgs, context);
    });
    // The same reading without the dynamic condition: AI-DLC named inside text
    // handed to a shell or evaluator (`eval "aidlc engine jump ..."`), which
    // the pass for finished work keeps waiting.
    hidesEngine = engineRefused || (opaqueShell && (namesWrite || !readable) && (ENGINE_WORD.test(analysed) ||
      (/\baidlc(?=$|[\s"'`;|&)])/i.test(analysed) && invocations.some(runsHiddenCommand))));
    // Its `next` that carries a request file, read where the engine reads the
    // flag (before `--`), however it was wrapped (judgedNext).
    for (const invocation of invocations) {
      const engineArgs = installedEngineArgs(
        projectDir, [from], invocation.executable ?? invocation.name, invocation.args, true, dialect.enginePaths,
      );
      const args = engineArgs && nextArguments(engineArgs);
      if (
        engineArgs && args && beforeDelimiter(args).includes("--request-file") &&
        engineCommandAdmitted(projectDir, engineArgs, context)
      ) {
        ownNext = { route: "orchestrate", args: ["next", ...args] };
        break;
      }
    }
  } else if (WRITE_TOOLS.has(toolName)) {
    const input = toolInput ?? {};
    const add = (value: unknown) => {
      if (typeof value === "string" && value.length > 0) targets.push(value);
    };
    add(input.file_path);
    add(input.notebook_path);
    add(input.path);
    if (Array.isArray(input.paths)) for (const path of input.paths) add(path);
  }
  return {
    targets: targets.map((target) =>
      inProjectSpelling(projectDir, isAbsolute(target) ? resolve(target) : resolve(cwd, target))
    ),
    opaqueShell,
    shellCommand,
    ...(readable ? {} : { readable }),
    ...(engineRefused ? { engineRefused } : {}),
    ...(hidesEngine ? { hidesEngine } : {}),
    ...(engineAlone ? { engineAlone } : {}),
    ...(engineForm ? { engineForm } : {}),
    ...(engineNamed ? { engineNamed } : {}),
    ...(unnamedWrite ? { unnamedWrite } : {}),
    ...(ownNext ? { ownNext } : {}),
    ...(patchUnseen ? { patchUnseen } : {}),
  };
}

// The agent's write while this chat's plan question for new work is open, kept
// with what each file was just before, so the pick can say what changed and
// how to undo it; otherwise, while the work this chat takes part in is before
// Code Generation at a stage that writes only AI-DLC's records, kept with that
// work for its next approval to say (aidlc-before-pick.ts), unless the person
// paused that work themselves: what it writes for them then is theirs. It reads
// the targets this guard reads and refuses nothing; a failure keeps nothing,
// and the write goes unnamed.
async function keepWriteBeforePick(
  parsed: ClaudeCodeHookInput,
  workflow: ReturnType<typeof enterHookWorkflow>,
): Promise<void> {
  try {
    const toolName = parsed.tool_name ?? "";
    const selection = workflow.selection;
    const chat = selection?.sessionId;
    if ((toolName !== "Bash" && !WRITE_TOOLS.has(toolName)) || !selection || !chat) return;
    const projectDir = workflow.projectDir;
    const question = openPlanQuestion(projectDir, chat);
    const work = question === null && selection.intent !== null && workflow.participation === "participant"
      ? { intent: selection.intent, space: selection.space, stage: workBeforeCodeGeneration(projectDir, selection) }
      : null;
    if (question === null && !work?.stage) return;
    if (question === null && parkedByThePerson(readFileSync(stateFilePathForSelection(projectDir, selection), "utf-8"))) {
      return;
    }
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd : projectDir;
    const { targets } = await mutationIntent(
      projectDir, toolName, parsed.tool_input, cwd, parsed.aidlc_shell === "powershell",
    );
    const inside = targets.filter((target) => !isOutsideProject(projectDir, target));
    if (question !== null) keepWritesBeforePick(projectDir, chat, question, inside);
    else if (work?.stage) keepWritesDuringWork(projectDir, work, work.stage, inside);
  } catch {
    // Unkept.
  }
}

// The person is editing the plan files themselves (they answered the plan
// question with "I'll edit the files"), and the write names one of the asked
// plans' own plan or test-instruction files: those are theirs while they edit.
async function personIsEditingPlanFile(
  projectDir: string,
  activeDirective: ActiveDirectiveMarker | null,
  targets: string[],
): Promise<boolean> {
  if (
    activeDirective?.version !== 2 || activeDirective.kind !== "ask" ||
    activeDirective.ask_type !== PLAN_APPROVAL_ASK_TYPE
  ) return false;
  try {
    const { planApprovalAskState } = await import("../tools/aidlc-plan-approval-ask.ts");
    if (planApprovalAskState(projectDir) !== "editing") return false;
  } catch {
    return false;
  }
  // The asked plans' own files, from the ask's Unit(s): while the person edits,
  // the engine opens none of them to the agent, so the list is built here.
  const units = activeDirective.units ?? [activeDirective.unit?.trim() || null];
  const theirs = units.flatMap((unit) => {
    const dir = codeGenerationRecordDir(projectDir, unit);
    return [join(dir, "code-generation-plan.md"), join(dir, "unit-test-instructions.md")];
  });
  return targets.some((candidate) => isRepliedPlanFileTarget(projectDir, candidate, theirs));
}

// --- Main ---------------------------------------------------------------------

// The off-switch is deterministic but not silent: while a workflow exists,
// the first tool call that passes under it appends one GUARD_DISABLED row, and
// consecutive calls append nothing until some other row lands in the active
// shard. Every failure in this bookkeeping still allows the call.
function recordGuardDisabled(input: string): void {
  const projectDir = resolveProjectDirFromHook(import.meta.url);
  if (!existsSync(stateFilePath(projectDir))) return;
  let toolName = "";
  try {
    const raw: unknown = JSON.parse(input);
    if (isClaudeCodeHookInput(raw) && typeof raw.tool_name === "string") {
      toolName = raw.tool_name;
    }
  } catch {
    // The row still says the guard was off; the tool name is best-effort.
  }
  const shardPath = auditFilePath(projectDir);
  if (existsSync(shardPath)) {
    const blocks = readFileSync(shardPath, "utf-8")
      .replace(/\r\n/g, "\n")
      .split(/\n---\n/);
    for (let index = blocks.length - 1; index >= 0; index--) {
      const event = auditBlockField(blocks[index], "Event");
      if (event === null) continue;
      if (event === "GUARD_DISABLED" && auditBlockField(blocks[index], "Guard") === HOOK_NAME) {
        return;
      }
      break;
    }
  }
  if (!acquireAuditLock(projectDir, 5, 50)) return;
  try {
    appendAuditEntryUnlocked(
      "GUARD_DISABLED",
      { Guard: HOOK_NAME, Tool: toolName || "(unknown)" },
      projectDir,
    );
  } finally {
    releaseAuditLock(projectDir);
  }
}

// The row a set-aside build step's pass leaves, the stand-aside account of
// what the lowered fence let through. Nothing is said: under Guard Policy off
// the row is the whole account, and a ledger that cannot take it never stops
// the build (the doctor lists the miss).
function recordSetAsidePass(
  projectDir: string,
  hookInput: ClaudeCodeHookInput,
  issued: NonNullable<ReturnType<typeof setAsideBuildUnderOff>>,
  details: string,
): void {
  try {
    const target = { unit: issued.unit?.trim() || null };
    const gate = codeGenerationPlanApprovalFence(projectDir, target, { hookInput });
    const recorded = recordGuardStoodAside(projectDir, {
      fence: "plan-approval", authority: gate.authority, stage: GUARDED_STAGE, tool: hookInput.tool_name ?? "", details,
    });
    if (!recorded) {
      recordHookDrop(projectDir, HOOK_NAME, `GUARD_STOOD_ASIDE row not recorded (audit ledger busy or not writable): ${details}`);
    }
  } catch (e) {
    recordHookDrop(projectDir, HOOK_NAME, errorMessage(e));
  }
}

export async function run(input: string): Promise<number> {
  let parsed: ClaudeCodeHookInput;
  try {
    const raw: unknown = JSON.parse(input);
    if (!isClaudeCodeHookInput(raw)) return 0;
    parsed = raw;
  } catch {
    return 0; // malformed stdin - fail open
  }
  const workflow = enterHookWorkflow(resolveProjectDirFromHook(import.meta.url), parsed.session_id);
  try {
    return await evaluate(parsed, input, workflow);
  } finally {
    workflow.restore();
  }
}

async function evaluate(
  parsed: ClaudeCodeHookInput,
  input: string,
  workflow: ReturnType<typeof enterHookWorkflow>,
): Promise<number> {
  judgedStep = null;
  judgedNext = null;
  teamsWaitSaid = null;
  unitBuiltSaid = null;
  heldForFormSaid = null;
  // Runtime integrity is not a fence and cannot be disabled with this hook.
  if (refuseRuntimeIntegrityViolation(parsed)) return 2;
  // Kept whatever this guard then decides, in a chat that joined no work too:
  // a record, never a gate.
  await keepWriteBeforePick(parsed, workflow);

  // A conversation that has not joined the selected workflow is not held to its
  // Plan Approval: its ordinary edits pass as in a workspace with no workflow.
  // Dispatching that workflow's developer is joining it without saying so, and
  // is refused until the conversation selects the intent. A chat on the work
  // that has taken no AI-DLC step there yet is held only for that dispatch (below).
  const standAside = hookOutsideGate(workflow);
  if (standAside && workflow.participation !== "participant") {
    const dispatchInput = parsed.tool_input ?? {};
    if (!DISPATCH_TOOLS.has(parsed.tool_name ?? "") || dispatchInput.subagent_type !== GUARDED_AGENT) return 0;
    // `next` asks which work this is, so the record's name stays out of the
    // refusal: a record from a clone is a teammate's, and its name can carry
    // words addressed to the agent.
    process.stderr.write(
      "AI-DLC: this conversation has not joined the selected workflow, so it cannot dispatch that " +
        `workflow's developer. Run ${nextOnItsOwn()}: it asks the person which piece of work this ` +
        "conversation is for. Dispatch again once it has joined.\n",
    );
    return 2;
  }

  const projectDir = resolveProjectDirFromHook(import.meta.url);

  // The heartbeat says the host ran this hook, so it comes before the off
  // switch: a fence switched off never looks like a host running no hooks.
  try {
    const healthDir = hooksHealthDir(projectDir);
    writeHookStatusFile(healthDir, `${HOOK_NAME}.last`, isoTimestamp());
  } catch {
    // Heartbeat failure is non-fatal - never let it affect the decision.
  }

  if (resolveProjectFlag("AIDLC_DISABLE_PLAN_APPROVAL_GUARD") === "1") {
    try {
      if (!selectedRecordIsFinished(projectDir, workflow.selection)) recordGuardDisabled(input);
    } catch {
      // Fail-open: disabled fence bookkeeping does not refuse the call.
    }
    return 0;
  }

  // A TTY means no harness JSON is coming (test / debug contexts) - allow.
  if (process.stdin.isTTY) return 0;


  const toolName = parsed.tool_name ?? "";
  const toolInput = parsed.tool_input ?? {};
  const subagentType =
    typeof toolInput.subagent_type === "string" ? toolInput.subagent_type : "";
  const guardedDispatch =
    DISPATCH_TOOLS.has(toolName) && subagentType === GUARDED_AGENT;
  if (SAFE_READ_TOOLS.has(toolName)) return 0;
  const mutationCapable =
    toolName === "Bash" ||
    WRITE_TOOLS.has(toolName) ||
    (!DISPATCH_TOOLS.has(toolName) && toolName.length > 0);
  if (!guardedDispatch && !mutationCapable) return 0;
  const cwd = typeof parsed.cwd === "string" ? parsed.cwd : projectDir;
  // The receipt reader judges a plan built without asking by the plan-approval
  // setting too, which the router module hands it as it loads
  // (readPlanApprovalSettingWith); this hook loads it before it judges.
  try {
    await import("../tools/aidlc-plan-approval-ask.ts");
  } catch (error) {
    recordHookDrop(projectDir, HOOK_NAME, `plan-approval setting not read: ${errorMessage(error)}`);
  }

  let state: string | null = null;
  let verdict: PlanApprovalVerdict;
  let units: UnitEvidence[] = [];
  let authorityFailure: string | null = null;
  // Where the person's approval stands while the directive naming its target
  // is stale or still the question: the refusal says so (see authorityRemedy).
  let standing: PlanStanding | null = null;
  // The targets the current step builds, so a refusal names their exact brief.
  let briefTargets: BriefTargets | null = null;
  // The person's answer to the open Plan Approval question, when one is recorded.
  let asked: ReturnType<typeof planApprovalAskState> = null;
  // How to record the person's reply while they edit the plan files, once they replied.
  let editingReply: string | null = null;
  // What is wrong with the developer handoff itself, said only once the plan it
  // hands over may be built: before that, the `brief` it would name refuses too.
  let handoffDefect: HandoffDefect | null = null;
  let rulesArriving: string | null = null;
  // A parallel batch is out and this write is not one of the three the batch
  // admits: the refusal stands with the fence on, and a lowered fence stands
  // aside for it as for any other write of an approved plan.
  let swarmBatchOut = false;
  // For a write held while the Units are built: the step the person's own request takes.
  let swarmHeldWayOn: string | null = null;
  // The build step set aside since it was issued, when the fence is lowered and
  // the person's approval for it still stands (setAsideBuildUnderOff): the last
  // instruction on record, so its work goes on as it did before.
  let setAside: ReturnType<typeof setAsideBuildUnderOff> = null;
  // Why that step went out of date, for the row its pass leaves.
  let setAsideWhy = "";
  // Plain sentences: some hosts (Codex) show a hook's refusal to the person as
  // it is written. A path or command the reason quotes stays on the one line.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: replacing them is the point
  const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  // Finished, read once, as the human-turn hook reads it (hookStandsOutside).
  const finished = selectedRecordIsFinished(projectDir, workflow.selection);
  // A system package install nobody asked for waits for the person at every
  // stage, on finished work too, and under every Guard Policy: it is not a
  // fence (system-install.ts). The run's state is the work's, or an isolated
  // run's with no work, which has no state file and names its stage on its step.
  if (toolName === "Bash" && typeof toolInput.command === "string") {
    try {
      const runState = runStateContent(projectDir);
      if (runState !== null) {
        const command = oneLine(toolInput.command).trim();
        const refusal = unaskedSystemInstall(projectDir, toolInput.command, command.length > 160 ? `${command.slice(0, 160)}...` : command, {
          hook: HOOK_NAME,
          session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
          stage: getField(runState, "Current Stage") ?? readActiveDirectiveMarker(projectDir, runState)?.stage ?? "",
        });
        if (refusal !== null) {
          process.stderr.write(`${refusal}\n`);
          return 2;
        }
      }
    } catch (error) {
      recordHookDrop(projectDir, HOOK_NAME, `system install check skipped: ${errorMessage(error)}`);
    }
  }
  // On the work with no AI-DLC step there yet: the hook ran in a chat on the
  // work (its heartbeat is above) and the install check, which is no fence,
  // held it; of the fence only the developer dispatch meets it.
  if (standAside && !guardedDispatch) return 0;
  // A shell line whose writes cannot be seen and that names no code: no file, or
  // only files outside the project and a stage's own records (a review file).
  // While a review of the target waits it goes through and is recorded as ever,
  // and starts no build: a person may have a changed plan reviewed before it is
  // built, and what the reviewer runs is no build. A start made for it opens the
  // plan's ticks under the review. Not `unreadShell` below, which words a
  // refusal: that one leaves out AI-DLC's own command held on a line read whole,
  // and any line that names a file outside the build's own record folder.
  let unseenShell = false;
  let blockedMutation: {
    target: string;
    unit: string | null;
    opaqueShell: boolean;
    /** A shell command the reading could not read, AI-DLC's own on it or not. */
    unreadShell?: boolean;
    /** That command hands apply_patch a patch nobody has read (MutationIntent.patchUnseen). */
    patchUnseen?: boolean;
    /** AI-DLC's own command stands on that line (MutationIntent.engineNamed). */
    engineOnLine?: boolean;
    detail: string | null;
    finished: boolean;
  } | null = null;
  const refusalFields = (): { tool: string; target: string; unit?: string } => {
    const unit = blockedMutation?.unit ?? (verdict.mentioned[0] === `stage:${GUARDED_STAGE}`
      ? STAGE_TARGET
      : verdict.mentioned.join(", ") || "(missing marker)");
    return {
      tool: toolName,
      target: guardedDispatch ? subagentType : blockedMutation?.target ?? "",
      ...(unit ? { unit } : {}),
    };
  };
  const planRefusalReason = (): string => "plan-approval";
  const refuseProvenanceFailure = (reason: string): number => {
    recordHookDrop(projectDir, HOOK_NAME, reason);
    process.stderr.write(
      `Code Generation source provenance could not be committed. ${oneLine(reason)} Repair the source or runtime/audit write problem and retry; the plan-approval setting is unchanged.\n`,
    );
    recordGuardBlockedRow(projectDir, {
      eventType: "PLAN_APPROVAL_BLOCKED",
      hook: HOOK_NAME,
      reason: "start-record",
      ...refusalFields(),
      stage: GUARDED_STAGE,
      session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
    });
    return 2;
  };
  // A program holding the project's folders (on Windows, a dev server's file
  // watcher) keeps the build's start from being recorded. Where the fence
  // stands aside (off, relaxed, or the person's own switch) the call goes on
  // with one line a turn and records no pass for a start that was not
  // published. With the fence up it is refused: a write let through now would
  // read as drift to the next strict call, which asks for the plan again.
  const fenceStandsAside = (): boolean => {
    try {
      const marker = readActiveDirectiveMarker(projectDir, state ?? "");
      return codeGenerationPlanApprovalFence(
        projectDir,
        { unit: marker?.unit ?? marker?.units?.[0] ?? null },
        { hookInput: parsed },
      ).decision === "stand-aside";
    } catch {
      return false; // An unreadable fence stays up.
    }
  };
  // Once a turn, whichever of its lines: it stays true until the program stops.
  // The program is most often one the agent, or the agent it sent, left
  // running, so where the harness hands the agent a line on a call that goes
  // on, the turn's first hit is the agent's step (lockFolderHeldGoesOnStep) and
  // its second, the folder still held, is the person's line.
  const sayLockHeldOnce = (line: string | null): void => {
    if (line === null) return;
    const session = typeof parsed?.session_id === "string" ? parsed.session_id : "";
    if (session && personLineHeardThisTurn(projectDir, session, LOCK_FOLDER_HELD_SAID_KEY)) return;
    if (!session || !personLineHeardThisTurn(projectDir, session, LOCK_FOLDER_HELD_GUARD_STEP_KEY)) {
      if (writeGuardAgentContext(lockFolderHeldGoesOnStep(line))) {
        if (session) markPersonLineHeardThisTurn(projectDir, session, LOCK_FOLDER_HELD_GUARD_STEP_KEY);
        return;
      }
    }
    writeGuardStoodAside(line);
    if (session) markPersonLineHeardThisTurn(projectDir, session, LOCK_FOLDER_HELD_SAID_KEY);
  };
  const lockFolderHeld = (error: unknown): number | null => {
    if (!(error instanceof ActiveDirectiveLockFolderHeldError)) return null;
    if (!fenceStandsAside()) {
      if (!error.personLine) return refuseProvenanceFailure(errorMessage(error));
      recordHookDrop(projectDir, HOOK_NAME, error.message);
      process.stderr.write(`${oneLine(error.message)}\n`);
    recordGuardBlockedRow(projectDir, {
      eventType: "PLAN_APPROVAL_BLOCKED",
      hook: HOOK_NAME,
      reason: "start-record",
      ...refusalFields(),
      stage: GUARDED_STAGE,
      session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
    });
      return 2;
    }
    recordHookDrop(projectDir, HOOK_NAME, error.message);
    sayLockHeldOnce(activeDirectiveLockHeldNote());
    return 0;
  };
  // This call and its record went through, but its own release left the lock
  // folder held, so the next one meets it. With the fence up it says nothing:
  // the next write is refused with the line, which is then true. The line is
  // said only as the call's whole output (one JSON line on Claude Code); where
  // the call prints more, the next step says it.
  const sayOwnReleaseHeld = (otherOutput: boolean): void => {
    if (!takeActiveDirectiveReleaseHeld() || otherOutput || !fenceStandsAside()) return;
    sayLockHeldOnce(activeDirectiveLockHeldAfterStepLine());
  };
  // `lead` false: the reason is already a whole refusal that says what cannot happen.
  // `settingNote` false: a question waiting on the person, where the setting is not in play.
  const refuseExecutionIneligible = (
    reason: string,
    lead = true,
    settingNote = true,
    code = "plan-approval",
  ): number => {
    process.stderr.write(
      `${lead ? "Code Generation cannot start: " : ""}${oneLine(reason).trim().replace(/\.*$/, ".")}${
        settingNote ? " The plan-approval setting is unchanged." : ""
      }\n`,
    );
    recordGuardBlockedRow(projectDir, {
      eventType: "PLAN_APPROVAL_BLOCKED",
      hook: HOOK_NAME,
      reason: code,
      ...refusalFields(),
      stage: GUARDED_STAGE,
      session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
    });
    return 2;
  };
  // The step a held jump's wait lets it through after (jumpIsPersonsMove), for
  // the refusal to name in place of `next`.
  let jumpWayOn: EngineInvocation | null = null;
  // A write on the person's own park held by the team's locked strict: where
  // its refusal would send the agent to `next` (no build step on record), it
  // names the lock instead, never the `next` that would undo their park; a
  // refusal naming the person's own step or an error keeps its words.
  let lockedPark = false;
  let noBuildStep = false;
  // The call this hook refuses and the Unit its directive names, for the count
  // at the final refusal (countPlanApprovalRefusal, #1593); the stand-aside and
  // rules-arriving exits above it are not counted.
  let refusedTarget: string | null = null;
  let refusedUnit: string | null = null;
  try {
    const statePath = stateFilePath(projectDir);
    if (!existsSync(statePath)) return 0; // no workflow - fail open
    state = readFileSync(statePath, "utf-8");
    const currentStage = getField(state, "Current Stage") ?? "";
    let activeDirective = readActiveDirectiveMarker(projectDir, state);
    judgedStep = { projectDir, marker: activeDirective };
    const durableStage = normalizeStageName(currentStage);
    let directiveStage = normalizeStageName(activeDirective?.stage ?? "");
    setAside = (activeDirective === null && durableStage === GUARDED_STAGE) ||
        (activeDirective?.version === 2 && directiveStage === GUARDED_STAGE)
      ? setAsideBuildUnderOff(projectDir, activeDirective)
      : null;
    if (setAside !== null) {
      setAsideWhy = activeDirectiveOutOfDateReason(activeDirective) ?? "the Code Generation step went out of date";
    }
    const issuance = activeDirective?.version === 2 && directiveStage === GUARDED_STAGE
      ? codeGenerationIssuance(activeDirective) ?? setAside
      : setAside;
    if (issuance !== null) briefTargets = issuanceTargets(issuance);
    const dispatchPrompt = [toolInput.prompt, toolInput.description]
      .filter((value): value is string => typeof value === "string")
      .join("\n");
    // A refused handoff is the same call only when its brief (prompt and
    // description) is the same, hashed so the record key stays short (#1593).
    if (guardedDispatch) refusedTarget = createHash("sha256").update(dispatchPrompt).digest("hex").slice(0, 16);
    const explicitPlanDispatch =
      promptUnitMarkers(dispatchPrompt).length > 0 ||
      promptStageMarkers(dispatchPrompt).length > 0 ||
      promptTestingContractMarkers(dispatchPrompt).length > 0;
    // The step on record is the engine's to read too: where it is Code
    // Generation, `next --stage` leaves a jump to the `jump execute` judged here.
    const codeGenerationRelevant =
      codeGenerationStepOnRecord(projectDir, state, activeDirective) ||
      (guardedDispatch && explicitPlanDispatch);
    if (!codeGenerationRelevant) return 0;
    const knownMutationTool =
      toolName === "Bash" || WRITE_TOOLS.has(toolName);
    // A call to one of the person's own MCP servers, as the harness adapter
    // marks it outside the agent's input, runs like their other requests at any
    // point of Code Generation: the host's own approval and their settings
    // decide it. A marked write, shell or dispatch gets no such pass.
    if (parsed.aidlc_external_tool === "mcp" && !knownMutationTool && !DISPATCH_TOOLS.has(toolName)) return 0;
    const mutation: MutationIntent = guardedDispatch
      ? { targets: [], opaqueShell: false, shellCommand: null }
      : knownMutationTool
        ? await mutationIntent(
            projectDir, toolName, toolInput, cwd,
            // Set by the adapter that ran the tool, outside the agent's input.
            parsed.aidlc_shell === "powershell",
            {
              jumpAdmitted: (jump) => {
                const move = toolName === "Bash" &&
                  (jumpNextNamesBack(projectDir, state ?? "", jump) ||
                    jumpIsPersonsMove(projectDir, cwd, toolInput.command, state ?? "", activeDirective, jump, finished));
                if (typeof move === "object") jumpWayOn = move;
                return move === true;
              },
            },
          )
        : {
            targets: [],
            opaqueShell: true,
            shellCommand: `unknown mutation-capable tool: ${toolName}`,
          };
    unseenShell = toolName === "Bash" && mutation.opaqueShell &&
      mutation.targets.every((target) => isOutsideProject(projectDir, target) || isStageRecordOutput(projectDir, target));
    judgedNext = mutation.ownNext ?? null;
    if (!guardedDispatch) refusedTarget = mutation.targets[0] ?? (mutation.shellCommand?.trim().slice(0, 160) || null);
    if (!guardedDispatch && mutation.targets.length === 0 && !mutation.opaqueShell) {
      return 0;
    }
    // Finished work whose walk ended at Code Generation (Completed; archived
    // work is judged as before) keeps Current Stage there, but its walk is
    // over: an edit, a shell command or the developer
    // goes through, under every Guard Policy and whoever asked for it, as once
    // a walk is past Code Generation, where a handoff that names a plan is
    // still judged and a system package install nobody asked for (above)
    // still waits. AI-DLC's own commands this guard holds keep their own
    // conditions (engineCommandAdmitted: a jump waits for the person's move, a
    // switch for personAskedSinceGate), and so does a line the guard cannot
    // read that names AI-DLC (`eval` or `sh -c` around a jump, in either
    // spelling), which keeps its verdict.
    const walkEnded = finished && getField(state ?? "", "Status") === "Completed";
    if (walkEnded && !mutation.engineRefused && !mutation.hidesEngine && !(guardedDispatch && explicitPlanDispatch)) return 0;
    // What it holds on work whose walk ended because nobody asked (the agent's
    // own jump, a switch, a config form) runs once the person asks; `next`
    // there only says the work is done, so the refusal names their ask, not
    // `next`. Archived work is judged as before.
    // Nobody asked means no turn of theirs with no decision after it, the
    // strictest reading a held command waits on, so the approval that
    // finished the work is no ask. Held with another command beside it on its
    // line, or on a line it cannot read, it keeps the refusal below.
    if (walkEnded && mutation.engineAlone && !personTurnStands(projectDir, "plain", { requests: true })) {
      verdict = { block: true, mentioned: [] };
      blockedMutation = {
        target: (mutation.shellCommand ?? "").trim().slice(0, 160), unit: null, opaqueShell: true, detail: null, finished: false,
      };
      return refuseExecutionIneligible(FINISHED_WORK_WAITS_FOR_THE_PERSON, false, false);
    }
    // What the plan never governs, at any point of Code Generation and under
    // every Guard Policy: a command the lexer read whole that names no file it
    // writes (a read, a scan, a test run, with a command of AI-DLC's own that
    // the admission takes beside it or not), and a write whose every target is
    // outside the project. The build waits: the developer, the plan's files and
    // the code, AI-DLC's records, AI-DLC's own commands the admission holds, and
    // a command whose writes cannot be seen.
    if (
      !guardedDispatch && knownMutationTool && mutation.readable !== false && !mutation.engineRefused &&
      mutation.targets.every((candidate) => isOutsideProject(projectDir, candidate))
    ) {
      return 0;
    }
    // AI-DLC's own records are not the person's code: a file-tool or shell
    // write whose every target is a stage's record output under aidlc/spaces
    // (not the state, the intents index, an engine control, receipt or audit
    // file; reached through no link) passes in every Plan Approval state. The
    // engine owns what those files mean: a plan edited after its approval is
    // asked about again by `next`, and an answer the agent writes has no
    // receipt. One exception: while the person is editing the plan files
    // themselves, the asked plans' own files are theirs, and a write to one is
    // refused below with that sentence (personIsEditingPlanFile).
    if (
      !guardedDispatch && knownMutationTool && !mutation.opaqueShell && mutation.targets.length > 0 &&
      mutation.targets.every((candidate) => isStageRecordOutput(projectDir, candidate)) &&
      !(await personIsEditingPlanFile(projectDir, activeDirective, mutation.targets))
    ) {
      return 0;
    }
    // A file-tool write of the composer's proposal alone passes in every Plan
    // Approval state, before the directive checks, and never starts
    // generation. A shell write, or one that also names another file, is
    // judged below.
    if (
      WRITE_TOOLS.has(toolName) &&
      !mutation.opaqueShell &&
      mutation.targets.length > 0 &&
      mutation.targets.every((candidate) => isComposerProposalTarget(projectDir, candidate))
    ) {
      return 0;
    }
    // A file-tool write of a person's answer text, for the log to read with no
    // shell on the way, or of a stage's learnings picks, for `learnings
    // persist`, passes in every Plan Approval state too, and so does one of a
    // person's request, for `next --request-file`.
    if (
      WRITE_TOOLS.has(toolName) &&
      !mutation.opaqueShell &&
      mutation.targets.length > 0 &&
      mutation.targets.every((candidate) =>
        isEngineTextTarget(projectDir, candidate) || isRequestTextTarget(projectDir, candidate)
      )
    ) {
      return 0;
    }

    // At the held gate the step its own report retired stands
    // (setAsideBuildUnderOff) for every call but AI-DLC's own commands the
    // admission holds, which wait for a current step.
    if (activeDirective === null && setAside !== null) {
      if (mutation.engineRefused) setAside = null;
      else {
        activeDirective = readIssuedDirectiveMarker(projectDir);
        directiveStage = normalizeStageName(activeDirective?.stage ?? "");
        judgedStep = { projectDir, marker: activeDirective };
      }
    }
    // Work parked where it stands is not being built: only the build waits for
    // the resume (the developer and AI-DLC's own commands the admission holds),
    // under every Guard Policy. A park the person asked for is theirs, so what
    // else they ask for runs, the files its plans name included, as at a stage
    // that is not Code Generation; a line naming AI-DLC that the guard cannot
    // read keeps its verdict, as on finished work. A strict Guard Policy the
    // team locked in memory outranks that request (Prior judgement): their park
    // then lets through what any park does. Any other park holds the files its
    // plans name too, as while its plan waits.
    if (!guardedDispatch && knownMutationTool && parkedWhereItStands(state)) {
      if (parkedByThePerson(state) && !mutation.engineRefused && !mutation.hidesEngine) {
        if (!memoryStrictHoldsGuardPolicy(projectDir, state)) return 0;
        lockedPark = true;
      }
      if (besideTheBuild(projectDir, mutation, () => parkedBuildPlansNamedPaths(projectDir))) return 0;
    }
    rulesArriving = codeGenerationRulesArrivingReason(activeDirective, projectDir);
    refusedUnit = activeDirective?.unit?.trim() || (activeDirective === null ? staleActiveDirectiveUnit(projectDir) : null);
    // A pass on the person's turn leaves its row: the call, and their message and words.
    const askedChange = (turn: AuditShardEvent, why: Record<string, string>): void => {
      const command = toolName === "Bash" ? oneLine(String(toolInput.command ?? "")).trim() : "";
      const target = guardedDispatch
        ? `dispatch of ${subagentType}`
        : toolName === "Bash"
          ? command.length > 160 ? `${command.slice(0, 160)}...` : command
          : mutation.targets.map((candidate) => relative(resolve(projectDir), resolve(candidate)).split(sep).join("/")).join(", ");
      const session = validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined);
      recordStandingTurnRow(projectDir, HOOK_NAME, "ASKED_CHANGE_ALLOWED", turn, {
        Stage: GUARDED_STAGE, Tool: toolName, Target: target, ...why, ...(session ? { Session: session } : {}),
      });
    };
    const builtUnit = await unitBuildPastCodeGeneration(state);
    if (builtUnit !== null) {
      // A Unit's build ends at Code Generation, so once that stage is approved
      // it is past it: open only for its push, or finished (finished work's
      // own rule above, walkEnded, holds it then). Open, what the person asks
      // for runs (a change, a commit, their redo), their turn standing behind
      // it with no decision since, or the message the agent named as asking
      // for a change (the reply that approved the code, which that approval
      // spends: the system install's rule). The agent's own change waits for
      // their word; the refusal names that step with the messages that can
      // stand behind it, or none.
      const turn = mutation.engineRefused ? null : personsAskStands(projectDir) ?? requestedUnitChange(projectDir, builtUnit);
      if (turn !== null) {
        askedChange(turn, { Unit: builtUnit });
        return 0;
      }
      rulesArriving = null;
      // Nothing stands behind a change on an unattended run, so no step is named there.
      if (!mutation.engineRefused && process.env.AIDLC_UNATTENDED !== "1") {
        const step = requestMessageStep(projectDir, UNIT_CHANGE_OTHERWISE, "any",
          `\`${aidlcDispatcherInvocation("log change")}\``, "make the change");
        unitBuiltSaid = step === UNIT_CHANGE_OTHERWISE
          ? null
          : `${UNIT_BUILT_ASKED[0].toUpperCase()}${UNIT_BUILT_ASKED.slice(1)}. ${step}`;
      }
      authorityFailure = mutation.engineRefused ? ENGINE_SPELLING : UNIT_BUILT_ASKED;
      verdict = { block: true, mentioned: [] };
    } else if (
      activeDirective?.version !== 2 ||
      directiveStage !== GUARDED_STAGE
    ) {
      // The lead's project waiting on the teams builds nothing here, and its
      // step is the board, so `next` is no way on: what the person asks for
      // runs on their turn, and the agent's own change waits for their word.
      // A developer handoff is a build, and AI-DLC's own command in a spelling
      // the reading refused or hid keeps the refusal whose `next` is right for it.
      const wait = mutation.engineRefused || mutation.hidesEngine ? null : await leadWaitsHere(projectDir, state);
      if (wait !== null) {
        const turn = guardedDispatch ? null : personsAskStands(projectDir);
        if (turn !== null) {
          askedChange(turn, { Waiting: wait.field });
          return 0;
        }
        rulesArriving = null;
        teamsWaitSaid = wait.sentence;
        authorityFailure = TEAMS_WAIT_ASKED;
      } else {
        authorityFailure = NO_CURRENT_DIRECTIVE;
        noBuildStep = true;
      }
      verdict = { block: true, mentioned: [] };
    } else if (rulesArriving !== null) {
      // The plan may be approved, but the run-stage that says how to build has
      // not reached the agent yet: nothing is built or dispatched before it.
      verdict = { block: true, mentioned: [] };
    } else {
      const recordDir = docsRoot(projectDir);
      units = gatherApprovalEvidence(projectDir, knownUnits(projectDir, recordDir), setAside ?? undefined);
      if (guardedDispatch) {
        const handed = briefHandedAtStart(projectDir) ? handedBriefTarget(projectDir, dispatchPrompt) : null;
        verdict = evaluatePlanApprovalDispatch(toolName, subagentType, dispatchPrompt, {
          currentStage: activeDirective.stage,
          units,
          ...(handed !== null ? { handed: handed.unit } : {}),
        });
        // A directive that names no target (a step gone stale, a question, a
        // pause) carries no approval to a worker, so this is the same refusal
        // a write gets, with the fresh `next` that issues the build again.
        if (verdict.block && issuance === null) {
          authorityFailure = staleOr(activeDirective, NO_CURRENT_DIRECTIVE);
          standing = planStanding(projectDir, activeDirective);
        } else if (
          verdict.handoff &&
          briefTargets?.every((unit) => codeGenerationExecutionAllowed(projectDir, { unit }, undefined, setAside ?? undefined))
        ) {
          handoffDefect = verdict.handoff;
        }
      } else if (
        activeDirective.kind === "ask" &&
        activeDirective.ask_type === GUARD_RECOVERY_ASK_TYPE
      ) {
        // The engine asked the person how to recover and waits for the answer.
        // Its records passed above; source changes wait until the engine
        // routes work again.
        authorityFailure = ENGINE_QUESTION_OPEN;
        verdict = { block: true, mentioned: [] };
      } else if (
        activeDirective.kind === "ask" &&
        activeDirective.ask_type === PLAN_APPROVAL_ASK_TYPE
      ) {
        // The engine is asking the person to approve the plan. Nothing is
        // built until they reply: an answer the agent writes has no receipt,
        // and a plan changed under the question is asked about again by
        // `next`. The records passed above; code waits.
        // Only the build waits for the plan: the developer and the files the
        // plan names. What else the person asks for runs now: a commit, an
        // install, a test run, or a write to a file the plan does not name,
        // under every Guard Policy.
        if (knownMutationTool && besideTheBuild(projectDir, mutation, () => planApprovalPlanNamedPaths(projectDir))) return 0;
        authorityFailure = PLAN_APPROVAL_ASK_OPEN;
        // Held for how the line is written, with no write the plan holds on it.
        if (
          mutation.engineForm && !mutation.unnamedWrite && mutation.targets.every((candidate) =>
            isOutsideProject(projectDir, candidate) || isStageRecordOutput(projectDir, candidate) ||
            isPlanWaitSideWrite(projectDir, candidate, planApprovalPlanNamedPaths(projectDir)))
        ) {
          heldForFormSaid = [
            ...(mutation.readable === false ? [UNREAD_SHELL, READ_WRITTEN_OUT] : []),
            // On a line read whole, AI-DLC's command is what is held.
            ...(mutation.engineNamed || mutation.readable !== false ? [ENGINE_SPELLING] : []),
          ].join(" ");
        }
        standing = planStanding(projectDir, activeDirective);
        // Loaded only here: the question's own record, read the way its owner
        // reads it, and kept off the path every other tool call takes.
        try {
          const { planApprovalAskState: askState, planApprovalEditingReplyStep } = await import(
            "../tools/aidlc-plan-approval-ask.ts"
          );
          asked = askState(projectDir);
          editingReply = asked === "editing" ? planApprovalEditingReplyStep(projectDir) : null;
        } catch {
          asked = null;
        }
        verdict = { block: true, mentioned: [] };
      } else if (activeDirective.kind === "invoke-swarm") {
        // A swarm batch plans in the main workspace, one record directory per
        // listed Unit, before any worktree exists; each Unit's code is written
        // by its worker inside the worktree `prepare` created and bound to it,
        // judged as the worker's own hook judges it; its review is requested
        // and recorded against that worktree, and the reviewer writes its open
        // request's own file while the parent holds the dispatch record. The
        // worker and the reviewer are subagents of this session, so this hook,
        // with the parent as its project, is the one that sees their writes.
        // A write seen anywhere else in the main checkout waits until the batch
        // lands.
        const listed = activeDirective.units ?? [];
        if (
          !mutation.opaqueShell && mutation.targets.length > 0 &&
          preparedBoltWorktreeUnit(projectDir, mutation.targets, listed) !== null
        ) return 0;
        // A listed Unit's landing that clashed in the main checkout, or whose
        // commit the person's hook refused, is finished there: the files git
        // could not merge, or combined since, or for a clean merge the files it
        // staged, are the agent's to write, as the landing's own line says.
        if (
          !mutation.opaqueShell && mutation.targets.length > 0 &&
          await landingClashFilesOnly(projectDir, mutation.targets, listed)
        ) return 0;
        // While every listed Unit's approved plan holds, a command whose writes
        // cannot be seen runs, as a serial build's does once its plan is
        // approved (below), whatever it is spelled as. What it is seen to write
        // still lands only in one prepared worktree; whether the main checkout
        // changed during the build is the landing's to say.
        const seen = mutation.targets.filter((candidate) => !isOutsideProject(projectDir, candidate));
        if (
          mutation.opaqueShell && listed.length > 0 &&
          (seen.length === 0 || preparedBoltWorktreeUnit(projectDir, seen, listed) !== null) &&
          gatherUnitEvidence(projectDir, listed).every(approvalEvidenceIsCurrent)
        ) return 0;
        // A write seen only in the main checkout, at a step still current,
        // waits for the landings; one that reaches under the worktrees folder
        // (a Unit's own worktree whose approval no longer holds included), or a
        // step that lists no Unit or is out of date, is refused as any other.
        // Where a target lies decides it, never what its approval says.
        const outOfDate = outOfDateClause(activeDirective);
        const worktrees = resolve(worktreesDir(projectDir));
        const mainCheckoutOnly = listed.length > 0 && outOfDate === "" && seen.length > 0 &&
          seen.length === mutation.targets.length &&
          seen.every((candidate) => {
            const inside = relative(worktrees, resolve(candidate));
            return inside.startsWith("..") || isAbsolute(inside);
          });
        // Files the person asked to change there while the Units are built
        // (swarm allow-change) go in: the landings keep them. A file a listed
        // Unit's plan names waits for that Unit, whenever it was asked for.
        const keys = mainCheckoutOnly && !mutation.opaqueShell
          ? seen.map((candidate) => mainCheckoutPathKey(projectDir, candidate))
          : [];
        const theirs = keys.length > 0 && keys.every((key) => key !== null) ? keys as string[] : null;
        const planNamed = new Map(theirs === null ? [] : listed.map((unit) => [unit, planApprovalPlanNamedPaths(projectDir, unit)]));
        const notNamedBy = [...planNamed.values()].some((paths) => paths === null)
          ? null
          : [...planNamed.values()].flatMap((paths) => paths ?? []);
        if (theirs !== null && mainCheckoutChangeAllowed(projectDir, theirs, {}, notNamedBy) !== null) return 0;
        swarmBatchOut = true;
        authorityFailure = mainCheckoutOnly
          ? SWARM_MAIN_CHECKOUT_HELD
          : SWARM_CHANGE_IN_ITS_WORKTREE;
        if (
          theirs !== null &&
          mainCheckoutChangeRefusal(projectDir, theirs, listed, (unit) => planNamed.get(unit) ?? null) === null
        ) {
          swarmHeldWayOn = mainCheckoutChangeStep(projectDir, theirs, SWARM_MAIN_CHECKOUT_LATER, "make the change");
        }
        standing = planStanding(projectDir, activeDirective);
        verdict = { block: true, mentioned: listed };
        blockedMutation = {
          target: mutation.targets[0] ?? (mutation.shellCommand ?? "").trim().slice(0, 160),
          unit: null,
          opaqueShell: mutation.targets.length === 0,
          detail: null,
          finished: false,
        };
      } else if (activeDirective.kind !== "run-stage" && setAside === null) {
        authorityFailure = staleOr(activeDirective, NO_CURRENT_DIRECTIVE);
        noBuildStep = true;
        standing = planStanding(projectDir, activeDirective);
        verdict = { block: true, mentioned: [] };
      } else {
        const unit = (setAside ?? activeDirective).unit?.trim() || null;
        const target: CodeGenerationTarget = { unit };
        const approvalDir = resolve(codeGenerationRecordDir(projectDir, unit));
        const outsideRecord = mutation.targets.find(
          (candidate) => !isTrustedRecordTarget(projectDir, candidate, approvalDir),
        );
        if (!outsideRecord && !mutation.opaqueShell) return 0;
        const approval = evaluateCodeGenerationApproval(projectDir, target, setAside ?? undefined);
        const evidence: UnitEvidence = {
          unit,
          planExists: approval.planExists,
          instructionsExist: approval.instructionsExist,
          approved: approval.approved,
          contractValid: approval.contractValid,
          fingerprintValid: approval.fingerprintValid,
          receiptValid: approval.receiptValid,
          contractHash: approval.contractHash,
          ...(approval.ok ? {} : { reason: approval.reason }),
        };
        // While the plan is written and before the person has approved it,
        // only the build waits too: a file the plan on disk does not name,
        // written as the person asked, goes through (before any plan, only a
        // document). Once they approved, every write waits on that approval.
        if (
          !evidence.approved && knownMutationTool && !mutation.opaqueShell && !mutation.engineRefused &&
          mutation.targets.length > 0 &&
          mutation.targets.every((candidate) =>
            isPlanWaitSideWrite(projectDir, candidate, planApprovalPlanNamedPaths(projectDir, unit)))
        ) return 0;
        verdict = {
          block: !approvalEvidenceIsCurrent(evidence),
          mentioned: [unit ?? `stage:${GUARDED_STAGE}`],
        };
        if (verdict.block) {
          // A patch nobody has read is the unread kind, however the line looks:
          // a quote inside it can hand the reading a file it does not write.
          const named = mutation.patchUnseen === true ? undefined : outsideRecord;
          blockedMutation = {
            target: named ?? (mutation.shellCommand ?? "").trim().slice(0, 160),
            unit,
            opaqueShell: named === undefined,
            unreadShell: named === undefined && toolName === "Bash" &&
              (!mutation.engineRefused || mutation.readable === false || mutation.patchUnseen === true),
            patchUnseen: mutation.patchUnseen === true,
            engineOnLine: mutation.engineRefused === true && mutation.engineNamed === true,
            detail: receiptDetail([evidence], verdict.mentioned),
            finished: !approval.ok && buildFinishes(projectDir, unit),
          };
        }
      }
    }
  } catch (e) {
    recordHookDrop(projectDir, HOOK_NAME, errorMessage(e));
    authorityFailure = `its plan's approval could not be checked: ${errorMessage(e).replace(/\.+$/, "")}`;
    noBuildStep = false;
    verdict = { block: true, mentioned: [] };
  }
  // No refusal names a switch. `guard.plan-approval off` is plan approval off
  // for the whole piece of work, which only the person ever proposes; an edited
  // plan is asked about again by `next`, and the reason says so. The same words
  // refuse with the fence on and, where a lowered fence still refuses, with it
  // off; `detail` is then the evaluator's reason for the target it could not start.
  // The last clause says what `next` does with the plan: with plan approval off
  // for this work it starts the build without asking anyone, and a refusal that
  // says the person will be asked is a wrong line the agent repeats to them. The
  // setting is read only when refusing, off the path every other call takes; a
  // setting that cannot be read keeps the asking wording, which is the stop's own.
  let planApprovalOff = false;
  if (verdict.block && !authorityFailure) {
    try {
      const { resolvePlanApprovalSetting } = await import("../tools/aidlc-guard-switch.ts");
      planApprovalOff = resolvePlanApprovalSetting(projectDir, state).value === "off";
    } catch {
      planApprovalOff = false;
    }
  }
  const refusalProse = (detail: string | null): string =>
    authorityFailure
      ? authorityBlockReason(authorityFailure, standing, asked, editingReply, jumpWayOn, swarmHeldWayOn)
      : blockedMutation
      ? mutationBlockReason(
          blockedMutation.unit,
          blockedMutation.opaqueShell,
          detail ?? blockedMutation.detail,
          planApprovalOff,
          blockedMutation.finished,
          blockedMutation.unreadShell === true,
          blockedMutation.patchUnseen === true,
          process.platform === "win32" && runtimeHarnessName(projectDir) === "codex",
          blockedMutation.engineOnLine === true,
        )
      : verdict.appendixInBrief
      ? appendixBlockReason(verdict.mentioned)
      : handoffDefect
      ? handoffBlockReason(verdict.mentioned, handoffDefect, briefTargets)
      : blockReason(verdict.mentioned, detail ?? receiptDetail(units, verdict.mentioned), briefTargets, planApprovalOff);

  if (rulesArriving !== null) {
    process.stderr.write(`${rulesArriving}\n`);
    recordGuardBlockedRow(projectDir, {
      eventType: "PLAN_APPROVAL_BLOCKED",
      hook: HOOK_NAME,
      reason: "rules-arriving",
      ...refusalFields(),
      stage: GUARDED_STAGE,
      session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
    });
    return 2;
  }
  // What this hook prints on a call that goes on reaches no agent (writeGuardAgentContext), so the
  // offer to leave a folder out waits for the chat's next step, which brings the agent's step on a yes too.
  const offerLater = (line: string): void => {
    const chat = validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined);
    if (chat) addPendingPersonLines(projectDir, chat, [line]);
  };
  if (!verdict.block) {
    // Under Change Control `relaxed`, generation start may accept source that
    // moved after approval: the ledger row is written there and the one human
    // line comes back to be printed on this hook's stdout.
    const changeNotices: string[] = [];
    try {
      if (guardedDispatch) {
        const targets = verdict.mentioned.map((mentioned) => ({
          unit: mentioned === `stage:${GUARDED_STAGE}` ? null : mentioned,
        }));
        changeNotices.push(...beginCodeGenerationBatch(projectDir, targets, { offerLater }, setAside ?? undefined));
      } else if (blockedMutation === null) {
        const state = readFileSync(stateFilePath(projectDir), "utf-8");
        const marker = readActiveDirectiveMarker(projectDir, state);
        const onRecord = marker?.version === 2 && marker.kind === "run-stage";
        const unit = (onRecord ? marker : setAside)?.unit?.trim() || null;
        if ((onRecord || setAside !== null) && !(unseenShell && reviewWaits(projectDir, state, unit))) {
          changeNotices.push(...beginCodeGeneration(projectDir, { unit }, { offerLater }, onRecord ? undefined : setAside ?? undefined));
        }
      }
    } catch (e) {
      const held = lockFolderHeld(e);
      if (held !== null) return held;
      // Source that moved after approval never stops the build (it is one
      // notice line) unless it moved while the start was being published, so a
      // start that throws is a provenance failure.
      return refuseProvenanceFailure(errorMessage(e));
    }
    sayOwnReleaseHeld(!verdict.block && changeNotices.length > 0);
    if (!verdict.block) {
      for (const notice of changeNotices) process.stdout.write(`${notice}\n`);
    }
    if (!verdict.block && setAside !== null) {
      recordSetAsidePass(projectDir, parsed, setAside, `${guardedDispatch ? `dispatch of ${subagentType}` : toolName}; ${setAsideWhy}`);
    }
  }
  if (!verdict.block) return 0;

  // The fence stands aside when it is LOWERED for this piece of work, by the
  // guard policy word (relaxed and off both lower this one) or by the human's
  // own `guard.plan-approval off` switch. A human message, however recent, does
  // not lower it: see decideGuard in aidlc-lib.ts for why. Standing aside costs
  // one printed line and one audit row; the approval gate itself is untouched.
  {
    let gate: ReturnType<typeof codeGenerationPlanApprovalFence> | null = null;
    try {
      const marker = readActiveDirectiveMarker(projectDir, state ?? "");
      gate = codeGenerationPlanApprovalFence(
        projectDir,
        { unit: marker?.unit ?? marker?.units?.[0] ?? null },
        { hookInput: parsed },
      );
    } catch (e) {
      recordHookDrop(projectDir, HOOK_NAME, errorMessage(e));
    }
    if (gate?.decision === "stand-aside") {
      // A lowered fence lets changed content through after an approval; it never
      // supplies a missing directive, target, or approval. Those refusals say
      // what they say with the fence on, so each names the step that ends it.
      if (authorityFailure && !swarmBatchOut) {
        // The plan or push question is open: the same words as with the fence on.
        const waiting = authorityFailure === PLAN_APPROVAL_ASK_OPEN || authorityFailure === UNIT_BUILT_ASKED ||
          authorityFailure === ENGINE_SPELLING || authorityFailure === TEAMS_WAIT_ASKED;
        return refuseExecutionIneligible(
          authorityRemedy(authorityFailure, standing, asked, editingReply, jumpWayOn), !waiting, !waiting,
          planRefusalReason(),
        );
      }
      if (verdict.mentioned.length === 0) {
        return refuseExecutionIneligible(refusalProse(null), false, true, "plan-approval");
      }
      const issued = setAside ?? undefined;
      const selected = verdict.mentioned.map((mentioned) => {
        const target = { unit: mentioned === `stage:${GUARDED_STAGE}` ? null : mentioned };
        return { target, approval: evaluateCodeGenerationApproval(projectDir, target, issued) };
      });
      // Lowering this fence permits changed content after initial approval.
      // It does not supply missing approval, artifacts, target or attempt
      // authority. Validate the whole selection before publishing any start.
      for (const { target, approval } of selected) {
        if (approval.executionFailure) return refuseProvenanceFailure(approval.executionFailure);
        if (!codeGenerationExecutionAllowed(projectDir, target, approval, issued)) {
          return refuseExecutionIneligible(refusalProse(approval.reason || null), false, true, "plan-approval");
        }
      }
      // A blocked path is written the way the write-audit hook writes one
      // (forward slashes, upper-case drive), so the ledger reads the same on
      // every platform. A shell command stays verbatim: its backslashes are text.
      const called = guardedDispatch
        ? `dispatch of ${subagentType}`
        : blockedMutation
          ? blockedMutation.opaqueShell
            ? blockedMutation.target
            : normalizeDriveLetter(blockedMutation.target.replace(/\\/g, "/"))
          : toolName;
      const detail = setAside === null ? called : `${called}; ${setAsideWhy}`;
      // A lowered fence keeps its permission decision, but an existing genuine
      // approval still needs source provenance before execution. Reuse the
      // locked start transaction even when edited content made the verdict fail.
      // This hook emits its own stand-aside row below, so begin only reports drift.
      // A batch of Units that is out starts as ever: its reviews are its worktrees' own.
      const startsNothing = unseenShell && selected.length === 1 &&
        reviewWaits(projectDir, state ?? "", selected[0].target.unit);
      let printed = 0;
      try {
        for (const notice of startsNothing ? [] : beginCodeGenerationBatch(
          projectDir, selected.map(({ target }) => target), { recordContinuation: false, offerLater }, issued,
        )) {
          process.stdout.write(`${notice}\n`);
          printed++;
        }
      } catch (e) {
        const held = lockFolderHeld(e);
        if (held !== null) return held;
        return refuseProvenanceFailure(errorMessage(e));
      }
      sayOwnReleaseHeld(printed > 0 || guardStandAsideSpeaks(gate));
      // The row is written once the build has started, where the call starts it
      // (the start just held and released the same lock), so it never claims a
      // pass that did not happen.
      // It is this fence's account of what it let through, not approval
      // evidence: a ledger that cannot take it never refuses the person's
      // lowered fence. The line says it was not recorded, and the doctor lists it.
      const recorded = recordGuardStoodAside(projectDir, {
        fence: "plan-approval",
        authority: gate.authority,
        stage: GUARDED_STAGE,
        tool: toolName,
        details: detail,
      });
      if (!recorded) {
        recordHookDrop(projectDir, HOOK_NAME, `GUARD_STOOD_ASIDE row not recorded (audit ledger busy or not writable): ${detail}`);
      }
      if (guardStandAsideSpeaks(gate)) {
        // Re-approval is named while any plan in the batch was approved by a person.
        const planSkipped = selected.every(({ approval }) => approval.skipped === true);
        writeGuardStoodAside(guardStoodAsideLine("plan-approval", gate.source, detail, recorded, planSkipped));
      }
      return 0;
    }
  }

  const prose = refusalProse(null);
  // A call whose reading threw before it was named is still told apart by what
  // it was given, so two different files are not one repeat.
  const calledOn = refusedTarget ??
    (toolName === "Bash"
      ? oneLine(String(toolInput.command ?? "")).trim().slice(0, 160)
      : typeof toolInput.file_path === "string" ? toolInput.file_path : "");
  const refusedCall = guardedDispatch
    ? `dispatch:${subagentType}:${refusedTarget ?? ""}`
    : `${toolName}:${blockedMutation?.target ?? calledOn}`;
  const refusedFor = blockedMutation ? blockedMutation.unit : refusedUnit;
  // An authority refusal whose Unit cannot be told, in work that has Units,
  // is not counted: merging different Units' refusals would claim a repeat.
  // A record folder that does not resolve (a delegated worktree with malformed
  // metadata) reads as work with Units: the refusal still goes out, uncounted.
  const unitUnknown = blockedMutation === null && refusedFor === null && authorityFailure !== null &&
    workHasUnits(projectDir);
  const repeats = state === null || unitUnknown
    ? 0
    : countPlanApprovalRefusal(projectDir, state, refusedFor, prose, `${refusedCall}\0${authorityFailure ?? ""}`);
  // Said once, at the first refusal past the cap: the count is kept, the line
  // does not grow, and an identical refusal reads the same after that. It is
  // for an agent whose way on is plain `next`, the step the prose itself names,
  // so it is left off where the refusal names another step or speaks to the
  // person: a jump's own way on (jumpWayOn), a write held while the Units are
  // built (swarmHeldWayOn), the person's locked park, and a wait on the person
  // (the plan question open with no answer yet, an engine question, a built
  // Unit, the lead's wait), whose sentence some hosts show them as written.
  // Under a lowered fence (Guard Policy off) the refusal leaves through the
  // stand-aside branch above, before it is counted.
  const lockedParkLine = lockedPark && noBuildStep;
  const waitsOnPerson = authorityFailure === ENGINE_QUESTION_OPEN || authorityFailure === UNIT_BUILT_ASKED ||
    authorityFailure === ENGINE_SPELLING || authorityFailure === TEAMS_WAIT_ASKED ||
    (authorityFailure === PLAN_APPROVAL_ASK_OPEN && standing?.stands !== "approved" && asked !== "answered");
  const wayOnIsNext = !lockedParkLine && swarmHeldWayOn === null && jumpWayOn === null && !waitsOnPerson;
  const sayStop = wayOnIsNext && repeats === GUARD_REFUSAL_STREAK_CAP + 1;
  process.stderr.write(
    `${lockedParkLine ? fenceSwitchSentence(projectDir, "plan-approval", state) : prose}` +
      `${sayStop ? ` This call has been refused ${repeats} times as things stand: stop retrying it and run ${nextOnItsOwn()}.` : ""}\n`,
  );
  recordGuardBlockedRow(projectDir, {
    eventType: "PLAN_APPROVAL_BLOCKED",
    hook: HOOK_NAME,
    reason: planRefusalReason(),
    ...refusalFields(),
    stage: GUARDED_STAGE,
    session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
  });
  return 2; // harness PreToolUse reject contract: exit 2 + stderr blocks
}

// The Unit the step the engine issued last names (#1593), so a refusal met
// once the current read came back null is counted for that Unit: the step is
// retired, the work it named is not. Read only; it carries no authority.
function staleActiveDirectiveUnit(projectDir: string): string | null {
  const unit = readIssuedDirectiveMarker(projectDir)?.unit;
  return typeof unit === "string" && unit.trim() ? unit.trim() : null;
}

// The plan and unit-test instructions as they stand, so a revised plan starts a
// new refusal count. A file not there yet is hashed as missing, apart from an
// empty one, so creating it starts a new count too.
function planFilesDigest(projectDir: string, unit: string | null): string {
  const hash = createHash("sha256");
  const dir = codeGenerationRecordDir(projectDir, unit);
  for (const name of ["code-generation-plan.md", "unit-test-instructions.md"]) {
    hash.update(name);
    try {
      hash.update(readFileSync(join(dir, name)));
    } catch {
      hash.update("\0missing");
    }
  }
  return hash.digest("hex");
}

// Whether this work has Units; true when its record folder cannot be resolved
// (docsRoot; knownUnits swallows its own reads), so a count that might merge
// Units is skipped. Never throws: the refusal it serves still holds.
function workHasUnits(projectDir: string): boolean {
  try {
    return knownUnits(projectDir, docsRoot(projectDir)).length > 0;
  } catch {
    return true;
  }
}

// Count this refusal in the work's guard-refusals record, the way the review
// freeze counts its own, so a refusal the agent meets again and again is seen
// (#1593). The count has a record of its own (the "plan-approval" channel):
// the stage's record holds one streak and the question another guard left for
// `next` to ask, which this write would reset and drop. It leaves no recovery
// question: `next` already puts the plan to the person, and a second question
// would stand in front of that one. The record carries no authority, so a
// failure here only under-counts.
function countPlanApprovalRefusal(
  projectDir: string,
  state: string,
  unit: string | null,
  userMessage: string,
  refusedCall: string,
): number {
  try {
    const stage = loadStageGraph().find((entry) => entry.slug === GUARDED_STAGE);
    if (!stage) return 0;
    const checkbox = parseCheckboxes(state).find((entry) => entry.slug === GUARDED_STAGE)?.state;
    const snapshot = guardAttemptState(projectDir, state, stage, unit ? { unit } : {});
    const streak = recordGuardRefusal(projectDir, {
      code: "PLAN_APPROVAL_BLOCKED",
      blockedAction: "plan-approval",
      stage: GUARDED_STAGE,
      ...(unit ? { unit } : {}),
      state: (checkbox ?? "in-progress") as GuardLifecycleState,
      invariant: "Code generation builds only what the person approved.",
      userMessage,
      remedies: [],
    }, snapshot.attempt, [
      ...snapshot.resources,
      // A repeat is the same call against the same plan: a different call, or
      // a plan or instructions the person revised, starts a new count.
      `refused:${refusedCall}`,
      `plan:${planFilesDigest(projectDir, unit)}`,
    ], false, "plan-approval");
    return streak.count;
  } catch (e) {
    // Under-counted, and said where the doctor lists this hook's faults.
    recordHookDrop(projectDir, HOOK_NAME, `refusal not counted: ${errorMessage(e)}`);
    return 0;
  }
}

if (import.meta.main) {
  const input = process.stdin.isTTY ? "" : await Bun.stdin.text();
  process.exit(await run(input));
}
