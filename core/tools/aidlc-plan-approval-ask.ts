// The engine-held Plan Approval question.
//
// Plan Approval used to be a ritual the conductor carried by hand: run a
// fingerprint command, paste its tags under an exact heading, record a
// session-keyed decision, wait, copy the recorded choice back, record a
// session-keyed answer. Every link could break, and the guard that protects
// code generation then blocked the commands needed to repair it.
//
// Now the engine asks. `next` notices that a Code Generation plan is ready and
// not yet approved and emits a `plan-approval` ask instead of the build
// run-stage. The human-turn hook reads the person's reply in their own words,
// takes the fingerprint of the files as they are at that moment, writes the
// questions file, the receipt, and the PLAN_APPROVAL_RECORDED row, and the next
// `next` builds. The conductor only shows the question and runs `next`.
//
// The receipt, its key, the questions-file tags, and the audit row keep the
// exact shape the old ritual produced, so everything that reads an approval
// (generation start, the worker brief, the swarm, team merge, worktree
// delegation) reads this one unchanged. What changed is who writes them.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { appendAuditEntryUnlocked } from "./aidlc-audit.ts";
import { earlyStartBrought, UPDATE_COMMIT_ASK, updateCommitAskedMark } from "./aidlc-unit-teams.ts";
import { changeShownPersonLines, isOpenPointsLine, MESSAGES_LEFT_OUT_LEAD, replyTurnsAfter } from "./aidlc-record-core.ts";
import { remoteBranchCopies } from "./aidlc-brought-files.ts";
import { personGitNameField } from "./aidlc-git-name.ts";
import {
  activeIntentUuid,
  assertNoSymlinkInChainOrThrow,
  auditBlockField,
  auditMark,
  type AuditMark,
  changeControlSourceLabel,
  claimAttemptFields,
  collectStalePlanApprovalReceipts,
  codexRolloutPath,
  composeGateOpen,
  conversationHasNotJoined,
  engineAskMark,
  enterHookWorkflow,
  hookStandsOutside,
  errorMessage,
  fenceSwitchSentence,
  firstLine,
  validSessionId,
  getField,
  isoTimestamp,
  isReadOnlyEngineProbe,
  isReplyTurn,
  personAtOwnTerminal,
  personRepliedAfter,
  personsGateReply,
  latestMainWorkflowStageRunFloorForProject,
  memoryStrictHoldsGuardPolicy,
  parseCheckboxes,
  pendingPersonLines,
  GUARD_RECOVERY_ASK_TYPE,
  PLAN_APPROVAL_ASK_TYPE,
  planApprovalRuntimeFile,
  readActiveDirectiveMarker,
  readAuditShardEvents,
  readBaselineSourceSnapshot,
  readPlanApprovalReceipt,
  readPlanApprovalRuntimeRecord,
  readProtectedQuestion,
  readWorkspaceSourceSnapshot,
  recordedSourceListingForCompare,
  rejectionAtRunFloor,
  rejectionIsFreshAttempt,
  removePlanApprovalRuntimeRecord,
  resolveGuardPolicy,
  runStateContent,
  sessionsDir,
  renderChangedPaths,
  sourceChangedOutsideAidlc,
  sourceListingChangedKeys,
  stalePlanApprovalReceiptsForTarget,
  stateFilePath,
  steeringPayloadAuthenticAt,
  steeringTokenKeyPathFor,
  toPosix,
  harnessDir,
  intentRepos,
  MESSAGE_SLOT,
  messageFill,
  UNBINDABLE_FINGERPRINT,
  visibleMarkdownLines,
  withActiveDirectiveLock,
  withAuditLock,
  withRepoBaselineAdditions,
  workspaceSourceFailureSuffix,
  workspaceSourceState,
  writeFileAtomic,
  writePlanApprovalReceipt,
  writePlanApprovalRuntimeRecord,
  writeWorkspaceSourceSnapshot,
  type ActiveDirectiveMarker,
  type PlanApprovalRuntimeReceipt,
  type WorkspaceSourceListing,
} from "./aidlc-lib.ts";
import { CHECK_GLOSS } from "./aidlc-guard-fences.ts";
import {
  planApprovalPromptSha256,
  approvalFingerprint,
  approvedPlanChangeLine,
  attemptRejectionClosed,
  codeGenerationBuildsWithoutSource,
  clearPlanApprovalOverrideOffered,
  codeGenerationExecutionAllowed,
  codeGenerationIssuance,
  codeGenerationRecordDir,
  codeGenerationTargetId,
  evaluateCodeGenerationApproval,
  keepApprovedPlanCopy,
  PlanApprovalUnbindableError,
  planAsSentBack,
  planWithTestingContract,
  readPlanApprovalSettingWith,
  readTestingContract,
  recordedApprovalFingerprint,
  replaceTestingContractSection,
  resolveCodeGenerationAuthority,
  resolveTestingPosture,
  testingContractCurrent,
  codeGenerationFinishedUnderPlanContract,
  stepNextCommand,
  testingContractDefectMessage,
  usableTestingContract,
  parkedByThePerson,
  parkLifted,
  type CodeGenerationApprovalUse,
  type CodeGenerationIssuance,
  type PlanApprovalPickerQuestion,
} from "./aidlc-testing-posture.ts";
import {
  noReplySince, PLAN_APPROVAL_OFF_AFTER_SHOWN_LINE, planApprovalOffLineOwed, QUESTION_ASKED_EVENTS, readMessage,
} from "./aidlc-message-store.ts";
import { openPlanQuestion, planQuestionWindow } from "./aidlc-question-store.ts";
import { buildOfferOver } from "./aidlc-source-offer.ts";
import { restartAheadLine } from "./aidlc-swarm-source.ts";
import {
  askedQuestionFields,
  boxQuestionId,
  engineAskAnsweredSince,
  newQuestionId,
  openSlotQuestionId,
  QUESTION_TEXT_FIELD,
  questionShows,
  questionTextSha,
  recordedQuestion,
  shownAgainFields,
} from "./aidlc-questions.ts";
import { APPROVAL_GATE_CHOICES, exactOptionPick, isNonAnswer, isOneOfChoices, pickerOffersChoices } from "./aidlc-reply-reader.ts";
import { aidlcDispatcherInvocation, aidlcToolInvocation, runtimeHarnessName } from "./aidlc-runtime-paths.ts";
import { type PlanApprovalSetting, planApprovalMemoryLockRefusal, resolvePlanApprovalSetting } from "./aidlc-guard-switch.ts";
import type {
  CodeGenerationPlanApprovalState,
  CodeGenerationPlanUnitState,
  Directive,
  InvokeSwarmDirective,
  PlanApprovalAskDirective,
  PlanApprovalAskTargetView,
  RunStageDirective,
} from "./aidlc-directive.ts";

// --- The protected record ------------------------------------------------------
//
// The question lives in the same protected runtime directory as the receipts,
// so no model tool can write it. The active-directive marker only carries the
// question to the conductor; the hook keeps the reply on THIS record. One
// open question per intent: a new one replaces the old.

export interface PlanApprovalAskTarget {
  unit: string | null;
  targetId: string;
  /** The fingerprint of the plan, instructions, and contract when asked. */
  fingerprint: string;
}

export interface PlanApprovalAskResult {
  unit: string | null;
  choice: "approve" | "request-changes" | "repair";
  /** The fingerprint the answer was given for. */
  fingerprint: string;
  /** The person's own words for a change request, kept verbatim. */
  feedback?: string;
  /** What the conductor must repair before asking again. */
  note?: string;
  /**
   * The repair was of a file the person edited themselves, so the question that
   * follows may say so. Absent when the engine or the agent broke it, or when
   * the agent's own work was simply missing: the person edited nothing then.
   */
  edited?: true;
  /** Recorded from the conductor's reading of the reply, not an exact pick. */
  read?: true;
  /** How many human turns were on record when it was recorded; a newer turn lets it change. */
  turns?: number;
}

export interface PlanApprovalAskReply {
  session: string;
  text: string;
  /** The person's message it came in, by its record's id. */
  messageId?: string;
  /**
   * How each plan of the question stood when the reply was kept, by target id:
   * the plan an approval in it is of. Absent on a reply an earlier release kept,
   * and for a plan that could not be read then.
   */
  plans?: Record<string, string>;
}

export interface PlanApprovalAskRecord {
  version: 1;
  askId: string;
  intentId: string;
  targets: PlanApprovalAskTarget[];
  /** The picker question; a picker reply answers only this question. */
  question: string;
  choices: string[];
  /** "editing": the person said they would edit the files and has not said done. */
  mode: "ask" | "editing";
  /** True until the first reply after the question is shown: only then does a bare yes answer it. */
  bound: boolean;
  /** When the question was last shown: showing it again moves it. */
  issuedAt: string;
  /**
   * When it was last shown in each chat, by the engine's session id; "" for a
   * showing whose chat the engine could not name, which may be any chat.
   */
  shownIn?: Record<string, string>;
  /** What the engine has to tell the conductor about the last answer (a repair, say). */
  lastNotice?: string;
  /**
   * The person's messages since the question was shown, kept verbatim by the
   * human-turn hook from whichever chat they arrive in. The conductor reads
   * them and records the choice the person made.
   */
  replies?: PlanApprovalAskReply[];
  /** Where the audit trail stood when the question was shown: an answer needs a reply after it. */
  repliesFrom?: AuditMark;
  /** Where it stood when this question was shown; their edit of the files moves repliesFrom, not this. */
  shownFrom?: AuditMark;
  /** A grouped change request that named no Unit, waiting for "which one". */
  pendingChange?: string;
  results?: PlanApprovalAskResult[];
  /** The question's id on the record (QUESTION_ASKED, aidlc-questions.ts); a record reopened for a fresh look keeps none. */
  questionId?: string;
}

function askPath(projectDir: string, intentId: string): string {
  const key = createHash("sha256").update(intentId, "utf-8").digest("hex").slice(0, 24);
  return planApprovalRuntimeFile(projectDir, `ask-${key}.json`);
}

export function readPlanApprovalAsk(projectDir: string, intentId: string): PlanApprovalAskRecord | null {
  const value = readPlanApprovalRuntimeRecord<PlanApprovalAskRecord>(
    askPath(projectDir, intentId),
    "Plan Approval question",
  );
  return value?.version === 1 && value.intentId === intentId &&
    typeof value.askId === "string" && /^[a-f0-9]{32}$/.test(value.askId) &&
    Array.isArray(value.targets) && value.targets.length > 0 &&
    typeof value.question === "string" && Array.isArray(value.choices) &&
    (value.mode === "ask" || value.mode === "editing")
    ? value : null;
}

/**
 * Where the person stands on the recorded Plan Approval question: not answered
 * yet, editing the files themselves, or answered (a choice is recorded and the
 * next `next` carries it out). Null when no question is recorded. The selected
 * work's unless another work's id is given.
 */
export function planApprovalAskState(
  projectDir: string,
  intentId = intentIdFor(projectDir),
): "unanswered" | "editing" | "answered" | null {
  const record = readPlanApprovalAsk(projectDir, intentId);
  if (record === null) return null;
  if (record.mode === "editing") return "editing";
  return (record.results?.length ?? 0) > 0 ? "answered" : "unanswered";
}

/**
 * While the person edits the plan files themselves and has replied since they
 * started, the step that records their reply: the plan handed back to the agent
 * (Request Changes, with what they asked of the plan after it, as the agent
 * read it) or the files finished (Approve Plan). Which it is, the agent reads.
 * Null until they reply, and for a question about several Units, where a reply
 * can be about some of them.
 */
export function planApprovalEditingReplyStep(projectDir: string): string | null {
  const record = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
  if (record?.mode !== "editing" || !record.replies?.length || record.targets.length > 1) return null;
  const answer = (details: string): string =>
    `\`${aidlcToolInvocation("log")} answer --stage code-generation --checkpoint plan-approval --details ${details}\``;
  return `record their answer: ${answer(`'${record.choices[1]}: <what they asked of the plan>'`)} when they handed ` +
    `the plan back to you, or ${answer(`"${record.choices[0]}"`)} when they finished it. When their reply is ` +
    "neither, answer it and leave the files to them";
}

function writePlanApprovalAsk(projectDir: string, record: PlanApprovalAskRecord): void {
  writePlanApprovalRuntimeRecord(
    projectDir,
    askPath(projectDir, record.intentId),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

// "Review the plan" from the person, for a target that would otherwise keep
// building: the next `next` asks for approval again before anything else runs.
// Said while the current directive names no plan (the work is paused, or a
// question with no Unit is open), it is for the plan the next `next` routes,
// in this piece of work: asking about that plan turns it into a request for
// each plan asked about.
function nextPlanReviewId(intentId: string): string {
  return `next:code-generation:${intentId}`;
}

// One file per piece of work and plan: every intent in the checkout shares this
// directory, so the same plan target in two intents keeps two requests.
function reviewRequestPath(projectDir: string, targetId: string, intentId: string): string {
  const key = createHash("sha256").update(`${intentId}\n${targetId}`, "utf-8").digest("hex").slice(0, 24);
  return planApprovalRuntimeFile(projectDir, `review-request-${key}.json`);
}

// Where a request written by an earlier release (keyed by the plan alone) is.
function legacyReviewRequestPath(projectDir: string, targetId: string): string {
  const key = createHash("sha256").update(targetId, "utf-8").digest("hex").slice(0, 24);
  return planApprovalRuntimeFile(projectDir, `review-request-${key}.json`);
}

function reviewRequestAt(path: string, targetId: string, intentId: string): boolean {
  const value = readPlanApprovalRuntimeRecord<{ version: number; targetId: string; intentId: string }>(
    path,
    "Plan Approval review request",
  );
  return value?.version === 1 && value.targetId === targetId && value.intentId === intentId;
}

function requestPlanApprovalReview(
  projectDir: string,
  targetId: string,
  intentId: string,
  feedback?: string,
): void {
  writePlanApprovalRuntimeRecord(
    projectDir,
    reviewRequestPath(projectDir, targetId, intentId),
    `${JSON.stringify({
      version: 1, targetId, intentId, requestedAt: new Date().toISOString(),
      ...(feedback !== undefined ? { feedback } : {}),
    })}\n`,
  );
}

// Several plans' requests are one request: every one is written, or none is.
function requestPlanApprovalReviews(projectDir: string, targetIds: string[], intentId: string): void {
  const written: Array<{ path: string; previous: string | null }> = [];
  try {
    for (const targetId of targetIds) {
      const path = reviewRequestPath(projectDir, targetId, intentId);
      const previous = existsSync(path) ? readFileSync(path, "utf-8") : null;
      requestPlanApprovalReview(projectDir, targetId, intentId);
      written.push({ path, previous });
    }
  } catch (error) {
    for (const { path, previous } of written.reverse()) {
      try {
        if (previous === null) removePlanApprovalRuntimeRecord(path);
        else writePlanApprovalRuntimeRecord(projectDir, path, previous);
      } catch {
        // The original error says what failed; this request is reported unrecorded.
      }
    }
    throw error;
  }
}

interface PendingPlanReview {
  unit: string | null;
  targetId: string;
  /** The person's words when they already asked for changes to a plan that was built. */
  feedback?: string;
}

/** Review requests for plans built without asking, for this intent. */
function pendingBuiltPlanReviews(projectDir: string, intentId: string): PendingPlanReview[] {
  const dir = dirname(planApprovalRuntimeFile(projectDir, "probe"));
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => /^review-request-[0-9a-f]{24}\.json$/.test(name)).sort();
  } catch {
    return [];
  }
  const pending: PendingPlanReview[] = [];
  for (const name of names) {
    const value = readPlanApprovalRuntimeRecord<{ version: number; targetId: string; intentId: string; feedback?: string }>(
      join(dir, name), "Plan Approval review request",
    );
    if (value?.version !== 1 || value.intentId !== intentId || typeof value.targetId !== "string") continue;
    if (value.targetId.startsWith("next:")) continue;
    const unit = value.targetId.startsWith("unit:") ? value.targetId.slice("unit:".length) : null;
    const questions = readText(join(codeGenerationRecordDir(projectDir, unit), QUESTIONS_FILE));
    // Only a plan the engine built without asking is "already built" here; any
    // other review request is the plan's own beat, handled by the router.
    if (!/^\[Answer\]:[ \t]*Plan approval off[ \t]*$/m.test(questions) && value.feedback === undefined) continue;
    // One plan is one review, even when an earlier release's request for it
    // sits beside this release's: the person's words win wherever they are.
    const same = pending.find((review) => review.targetId === value.targetId);
    if (same) {
      if (!same.feedback && value.feedback) same.feedback = value.feedback;
      continue;
    }
    pending.push({ unit, targetId: value.targetId, ...(value.feedback ? { feedback: value.feedback } : {}) });
  }
  return pending;
}

/**
 * Whether the person asked to see this target's plan again ("Review the
 * plan"), for its current plan or the next one; false when the target cannot be
 * named.
 */
export function codeGenerationPlanReviewRequested(
  projectDir: string,
  unit: string | null,
  intentId: string = intentIdFor(projectDir),
): boolean {
  let targetId: string;
  try {
    targetId = codeGenerationTargetId({ unit });
  } catch {
    return false;
  }
  return planApprovalReviewRequested(projectDir, targetId, intentId) ||
    planApprovalReviewRequested(projectDir, nextPlanReviewId(intentId), intentId);
}

/**
 * A target whose plan stands only as its finished build reads it (a practice
 * kept after its review, codeGenerationFinishedUnderPlanContract): "finishes"
 * when its next step is the finish, "plan-review" while the person asked to see
 * the plan again, which the plan question answers first. Null for any other
 * target, or when it cannot be told. `next`, the write guard's refusal and the
 * completion hold all read it, so they say the same.
 */
export function codeGenerationFinishedBuild(projectDir: string, unit: string | null): "finishes" | "plan-review" | null {
  try {
    if (!codeGenerationFinishedUnderPlanContract(projectDir, unit)) return null;
    return codeGenerationPlanReviewRequested(projectDir, unit) ? "plan-review" : "finishes";
  } catch {
    return null;
  }
}

/** Whether the target's next step is the finish of its build (codeGenerationFinishedBuild). */
export function codeGenerationBuildFinishes(projectDir: string, unit: string | null): boolean {
  return codeGenerationFinishedBuild(projectDir, unit) === "finishes";
}

export function planApprovalReviewRequested(projectDir: string, targetId: string, intentId: string): boolean {
  return reviewRequestAt(reviewRequestPath(projectDir, targetId, intentId), targetId, intentId) ||
    reviewRequestAt(legacyReviewRequestPath(projectDir, targetId), targetId, intentId);
}

function clearPlanApprovalReviewRequest(projectDir: string, targetId: string, intentId: string): void {
  removePlanApprovalRuntimeRecord(reviewRequestPath(projectDir, targetId, intentId));
  const legacy = legacyReviewRequestPath(projectDir, targetId);
  if (reviewRequestAt(legacy, targetId, intentId)) removePlanApprovalRuntimeRecord(legacy);
}

const STAGE = "code-generation";
const PLAN_FILE = "code-generation-plan.md";
const INSTRUCTIONS_FILE = "unit-test-instructions.md";
const QUESTIONS_FILE = "code-generation-questions.md";

export const PLAN_APPROVAL_CHOICES = ["Approve Plan", "Request Changes", "I'll edit the files"] as const;
export const GROUPED_PLAN_APPROVAL_CHOICES = ["Approve all", "Request Changes", "I'll edit the files"] as const;

// The engine's answer marks in the questions file. Team merge reads the
// lettered approval; every other reader accepts it too.
const APPROVED_ANSWER = "A. Approve Plan";
const CHANGES_ANSWER = "B. Request Changes";

function readText(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } catch {
    return "";
  }
}

function targetLabel(unit: string | null): string {
  return unit ?? "this piece of work";
}

function labels(units: Array<string | null>): string {
  const names = units.map(targetLabel);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// --- Is the plan ready to be approved? ---------------------------------------
//
// The engine never asks a question it could not accept: an Approve on a plan
// whose Testing Contract is missing, broken, or out of date would record
// nothing. `next` writes that block itself; what it cannot write, and an empty
// plan or instructions, are repairs to finish first, each named in one sentence.

export type PlanReadiness = { ready: true; written?: true } | { ready: false; note?: string };

// What the check does with a Testing Contract block the engine would write:
// "write" writes it (the engine's own routing, `next` and `continue`), "count"
// reads the plan as ready without writing it (a reader asking whether the
// question is due), "as-is" reads the plan as it stands (the Stop hook's
// read-only probe).
export type ContractBlockUse = "write" | "count" | "as-is";

// `theirEdit`: the person's own edit left the plan as it is (their repair
// result), so their words in the section are kept after the block.
export function codeGenerationPlanReadiness(
  projectDir: string,
  unit: string | null,
  contract: ContractBlockUse = "as-is",
  theirEdit = false,
): PlanReadiness {
  const dir = codeGenerationRecordDir(projectDir, unit);
  const plan = readText(join(dir, PLAN_FILE));
  const instructions = readText(join(dir, INSTRUCTIONS_FILE));
  // Not started yet: plain planning, nothing to say.
  if (!plan.trim() && !instructions.trim()) return { ready: false };
  if (!plan.trim()) return { ready: false, note: `${PLAN_FILE} is missing or empty: write the plan, then run next.` };
  if (!instructions.trim()) {
    return { ready: false, note: `${INSTRUCTIONS_FILE} is missing or empty: write it beside the plan, then run next.` };
  }
  const read = readTestingContract(plan);
  // The block is engine output, so the engine writes it into the plan when it
  // is missing, broken or out of date: a block copied by hand can break, and an
  // agent with only a shell may never copy it right. Only that section is
  // written (planWithTestingContract); a plan it cannot be written into, a
  // posture that cannot be resolved or a failed write keeps the repairs below.
  if (contract !== "as-is") {
    try {
      const current = resolveTestingPosture(projectDir);
      const written = usableTestingContract(current) &&
          ("defect" in read || !testingContractCurrent(projectDir, read.contract, current))
        ? planWithTestingContract(plan, current, theirEdit)
        : null;
      if (written !== null) {
        if (contract === "count") return { ready: true };
        // The plan keeps its own time: the block is the engine's, no revision
        // of the plan (a redo after a turn-down reads that time to tell the
        // first build's plan from one revised for the lead's words).
        const before = statSync(join(dir, PLAN_FILE));
        writeFileAtomic(join(dir, PLAN_FILE), written);
        utimesSync(join(dir, PLAN_FILE), before.atime, before.mtime);
        return { ready: true, written: true };
      }
    } catch {
      // The repairs below.
    }
  }
  if ("defect" in read) {
    return { ready: false, note: testingContractDefectMessage(read.defect, "run next") };
  }
  if (!testingContractCurrent(projectDir, read.contract)) {
    return {
      ready: false,
      note: "The plan's Testing Contract is out of date: memory, scope, test strategy, project type, or the " +
        `installed AIDLC version changed since it was rendered. Run \`${aidlcToolInvocation("testing-posture")} render\`, ` +
        "replace the whole `## Testing Contract` section with its output, then run next.",
    };
  }
  if (!usableTestingContract(read.contract)) {
    return {
      ready: false,
      note: "The plan's Testing Contract has missing or inconsistent executable fields. Re-render it and replace " +
        "the whole `## Testing Contract` section, then run next.",
    };
  }
  return { ready: true };
}

// --- What the person sees ----------------------------------------------------

const SUMMARY_HEADING_RE = /^(#{1,6})[ \t]+summary[ \t]*#*[ \t]*$/i;
const HEADING_RE = /^(#{1,6})[ \t]+/;
const TASK_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX-]\]/;
// The Touches line: its first word is Touches, in bold or code or not.
const TOUCHES_LINE_RE = /^[*_`]*touches(?![a-z])/i;

/**
 * The few lines the question shows for one plan. Step 2 asks for a
 * `## Summary` section with Builds / Touches / Tests lines, and an Adds line
 * when the plan adds an element no requirement asks for; without one, the
 * engine counts plan steps instead of refusing. A line is cut at 200
 * characters, except the Touches line: it names the person's own files the
 * build changes, often at its end, so it is shown whole. A question box too
 * small for it shows the plan's path instead (boxText).
 */
export function planSummaryLines(plan: string, instructions: string): string[] {
  // Only what renders: nothing hidden in a comment or a code block reaches the
  // question.
  const lines = visibleMarkdownLines(plan);
  const start = lines.findIndex((line) => SUMMARY_HEADING_RE.test(line.trim()));
  const summary: string[] = [];
  if (start >= 0) {
    const depth = (SUMMARY_HEADING_RE.exec(lines[start].trim())?.[1] ?? "##").length;
    for (const line of lines.slice(start + 1)) {
      const heading = HEADING_RE.exec(line);
      if (heading && heading[1].length <= depth) break;
      const text = line.trim().replace(/^(?:[-*+]|\d+[.)])[ \t]+/, "").trim();
      if (text) summary.push(text.length > 200 && !TOUCHES_LINE_RE.test(text) ? `${text.slice(0, 197)}...` : text);
      if (summary.length === 5) break;
    }
  }
  if (summary.length > 0) return summary;
  const steps = lines.filter((line) => TASK_LINE_RE.test(line)).length;
  const fallback = [steps === 1 ? "1 plan step" : `${steps} plan steps`];
  if (instructions.trim()) fallback.push(`Tests: see ${INSTRUCTIONS_FILE}`);
  return fallback;
}

// `under` is what the question says under the summary when it is asked or its
// record rewritten (underSummary); without it, the plan's own lines alone.
function targetView(projectDir: string, unit: string | null, under: readonly string[] = []): PlanApprovalAskTargetView {
  const dir = codeGenerationRecordDir(projectDir, unit);
  const rel = (name: string) => toPosix(relative(projectDir, join(dir, name)));
  const summary = planSummaryLines(readText(join(dir, PLAN_FILE)), readText(join(dir, INSTRUCTIONS_FILE)));
  return {
    unit,
    plan_path: rel(PLAN_FILE),
    instructions_path: rel(INSTRUCTIONS_FILE),
    questions_path: rel(QUESTIONS_FILE),
    summary: [...summary, ...under],
  };
}

/**
 * What already changed in the workspace source that no approved plan accounts
 * for, said in the question so the person approves with that in front of them:
 * an agent that ran ahead of the plan, or their own edits. Measured from the
 * later of this stage's own start (its STAGE_STARTED Source Baseline) and the
 * previous plan approval in this stage (the workspace snapshot kept at each
 * approval), so a later Unit's question does not repeat what the person saw
 * when they approved the earlier one, and a unit-major run's first question
 * does not reach back into earlier stages. A repo that joined the work since
 * that start counts from what it held when it joined, as the stage's own
 * baseline counts it (withRepoBaselineAdditions). The files the plans approved since
 * that start name are their own build, not something that ran ahead, and
 * AI-DLC's own files (an update the person took) are nobody's, nor is what the
 * list leaves out now (recordedSourceListingForCompare), nor a file
 * exactly as the remote branch of its own repository holds it (a teammate's
 * commit pulled, a checkout as cloned: remoteBranchCopies). Nothing
 * is said when the start is not on record or cannot be read, or nothing changed.
 */
function changedBeforeApprovalLine(projectDir: string): string | null {
  try {
    const current = workspaceSourceState(projectDir);
    if (current === null) return null;
    const events = readAuditShardEvents(projectDir);
    const rows = events
      .filter((row) =>
        auditBlockField(row.block, "Stage") === STAGE &&
        (row.event === "STAGE_STARTED" || row.event === "PLAN_APPROVAL_RECORDED" || row.event === "PLAN_APPROVAL_SKIPPED"))
      .sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
        if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
        return a.pos - b.pos;
      });
    const last = rows.at(-1);
    if (last === undefined) return null;
    let start: WorkspaceSourceListing | null = null;
    if (last.event === "STAGE_STARTED") {
      const baseline = auditBlockField(last.block, "Source Baseline");
      start = baseline === null ? null : readBaselineSourceSnapshot(projectDir, STAGE, baseline);
    } else {
      const targetId = auditBlockField(last.block, "Plan Target");
      const runFloor = auditBlockField(last.block, "Run floor");
      const fingerprint = auditBlockField(last.block, "Approval Fingerprint");
      const receipt = targetId !== null && runFloor !== null && fingerprint !== null
        ? readPlanApprovalReceipt(projectDir, { targetId, runFloor, fingerprint })
        : null;
      const recorded = receipt === null ? null : readWorkspaceSourceSnapshot(projectDir, STAGE, receipt.plannedSourceSha256);
      start = recorded;
    }
    if (start === null) return null;
    const joined = withRepoBaselineAdditions(projectDir, STAGE, { state: "ready", listing: start }, events, last);
    if (joined.state !== "ready") return null;
    const base = recordedSourceListingForCompare(projectDir, joined.listing, current);
    // The plans approved since this stage started: what they name is their build.
    const approved: Array<string | null> = [];
    for (let index = rows.length - 1; index >= 0 && rows[index].event !== "STAGE_STARTED"; index--) {
      approved.push(auditBlockField(rows[index].block, "Unit"));
    }
    const named = approved.length === 0 ? [] : plansNamedPaths(projectDir, approved).map((path) => path.replace(/\/+$/, ""));
    const theirBuild = (path: string): boolean =>
      named.some((entry) =>
        path === entry || path.startsWith(`${entry}/`) || (!entry.includes("/") && path.split("/").at(-1) === entry));
    // A file an early start's branch brought is where the build started: as it was then.
    const now = new Map(current.listing);
    for (const key of earlyStartBrought(projectDir, sourceListingChangedKeys(base, current.listing))) {
      const was = base.get(key);
      if (was === undefined) now.delete(key);
      else now.set(key, was);
    }
    // A file the remote branch of its own repository holds as it is now reads as the start had it.
    for (const [key, copy] of remoteBranchCopies(projectDir, base, current.listing, sourceListingChangedKeys(base, current.listing))) {
      if (!copy.held) continue;
      const was = base.get(key);
      if (was === undefined) now.delete(key);
      else now.set(key, was);
    }
    const changed = sourceChangedOutsideAidlc(projectDir, base, now).filter((path) => !theirBuild(path));
    if (changed.length === 0) return null;
    return changed.length === 1
      ? `Already changed before you approved: ${renderChangedPaths(changed)}.`
      : `Already changed before you approved (${changed.length} files): ${renderChangedPaths(changed)}.`;
  } catch {
    return null;
  }
}

// A word in a plan that names a file or folder: it has a "/" or a file
// extension, and no scheme, flag or variable.
const PLAN_PATH_WORD_RE = /^[A-Za-z0-9_.@~][A-Za-z0-9_.@~/+-]*$/;
// What ends a word in a plan (the system-install hold reads a plan's words the same way).
export const PLAN_WORD_BREAK = /[\s`'"()<>[\]{},;|*]/;

/**
 * The files and folders the waiting plans name, project-relative with "/":
 * every path-like word in each asked plan and its test instructions, the
 * Touches line and the steps alike, leaving out the engine's own Testing
 * Contract block and AI-DLC's own files. A folder ends in "/". Empty when they
 * name none; null when no plan question is open or its plans cannot be read.
 */
export function planApprovalPlanNamedPaths(projectDir: string): string[] | null {
  try {
    const open = currentPlanApprovalAsk(projectDir, "some");
    return open === null ? null : plansNamedPaths(projectDir, open.record.targets.map((target) => target.unit));
  } catch {
    return null;
  }
}

/** The same, for one target's plan as it is on disk, before its question is asked. */
export function codeGenerationPlanNamedPaths(projectDir: string, unit: string | null): string[] | null {
  try {
    return plansNamedPaths(projectDir, [unit]);
  } catch {
    return null;
  }
}

function plansNamedPaths(projectDir: string, units: Array<string | null>): string[] {
  const own = ["aidlc/", `${harnessDir()}/`];
  const repos = intentRepos(projectDir);
  const named = new Set<string>();
  for (const unit of units) {
    const dir = codeGenerationRecordDir(projectDir, unit);
    for (const file of [PLAN_FILE, INSTRUCTIONS_FILE]) {
      const written = readText(join(dir, file)).replace(/^## Testing Contract[^\n]*\n\s*```json[\s\S]*?\n```/m, "");
      const { words: qualified, rest: text } = repoQualifiedWords(written, repos);
      for (const word of qualified) named.add(word);
      for (const raw of text.split(new RegExp(`${PLAN_WORD_BREAK.source}+`))) {
        const word = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/[.:!?]+$/, "");
        if (word.length > 300 || word.startsWith("..") || word.includes("//") || !PLAN_PATH_WORD_RE.test(word)) continue;
        if (own.some((prefix) => word.startsWith(prefix)) || [PLAN_FILE, INSTRUCTIONS_FILE, QUESTIONS_FILE].includes(word)) continue;
        if (word.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(word)) named.add(word);
      }
    }
  }
  return [...named];
}

// The recorded repos the plans name a file or folder in, in work with more than
// one: a path counts for a repo when it starts with the repo's name. Read from
// the plans' own paths, as the guard reads them, so a summary line cut at 200
// characters, or a box that shows only the plan's path, never hides one. None
// on any failure: the question goes out without them.
function namedRepos(projectDir: string, units: Array<string | null>): string[] {
  try {
    const repos = intentRepos(projectDir);
    if (repos.length < 2) return [];
    const named = plansNamedPaths(projectDir, units);
    return repos.filter((repo) => named.some((path) => path.startsWith(`${repo}/`)));
  } catch {
    return [];
  }
}

// What the question says under the summary: the repos the plans name, then the
// source that already changed (changedBeforeApprovalLine).
function underSummary(projectDir: string, units: Array<string | null>, changed: string | null): string[] {
  const repos = namedRepos(projectDir, units);
  const named = repos.length === 0
    ? []
    : [units.length > 1 ? `These plans name files in ${labels(repos)}.` : `Names files in ${labels(repos)}.`];
  return changed === null ? named : [...named, changed];
}

// A recorded repo's files as a plan names them, `<repo>/<path>`: the word split
// above stops at a space or a bracket and keeps ASCII words only, and a repo's
// folder name may hold either. Each recorded name is found by plain string
// search, without case on Windows as the guard compares (isPlanWaitSideWrite),
// and kept as the work records it. Where two names match at one place, the
// span that starts first and is longest wins, so "my lib/x" is not also
// "lib/x"; the text comes back with the spans taken blanked out, for the
// word split.
function repoQualifiedWords(text: string, repos: readonly string[]): { words: string[]; rest: string } {
  const slashed = text.replace(/\\/g, "/");
  const folding = process.platform === "win32" && slashed.toLowerCase().length === slashed.length;
  const haystack = folding ? slashed.toLowerCase() : slashed;
  const boundary = (at: number): boolean =>
    at === 0 || PLAN_WORD_BREAK.test(slashed[at - 1]) ||
    (slashed.slice(at - 2, at) === "./" && (at === 2 || PLAN_WORD_BREAK.test(slashed[at - 3])));
  const found: Array<{ at: number; end: number; word: string }> = [];
  for (const repo of repos) {
    const needle = folding ? `${repo}/`.toLowerCase() : `${repo}/`;
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
      if (!boundary(at)) continue;
      let end = at + needle.length;
      while (end < slashed.length && !PLAN_WORD_BREAK.test(slashed[end])) end++;
      const rest = slashed.slice(at + needle.length, end).replace(/[.:!?]+$/, "");
      if (rest.length > 300 || rest.startsWith("..") || rest.includes("//") || !/^[A-Za-z0-9_.@~/+-]*$/.test(rest)) continue;
      found.push({ at, end, word: `${repo}/${rest}` });
    }
  }
  found.sort((a, b) => a.at - b.at || b.end - a.end);
  const words: string[] = [];
  let rest = text;
  let taken = -1;
  for (const span of found) {
    if (span.at < taken) continue;
    words.push(span.word);
    rest = `${rest.slice(0, span.at)}${" ".repeat(span.end - span.at)}${rest.slice(span.end)}`;
    taken = span.end;
  }
  return { words, rest };
}

// What the person reads when their own edit broke the generated block and the
// engine put it back: the term is the one their plan file shows, with a few
// plain words on what it does for them, because nobody should need the
// vocabulary to answer the question.
const REPAIRED_CONTRACT = "I repaired the plan's Testing Contract (the test rules your build follows).";

function planQuestion(units: Array<string | null>, repaired: boolean): string {
  if (units.length > 1) {
    return repaired
      ? `${REPAIRED_CONTRACT} Approve these ${units.length} code plans?`
      : `Approve these ${units.length} code plans?`;
  }
  const unit = units[0] ?? null;
  if (repaired) {
    return unit === null
      ? `${REPAIRED_CONTRACT} Build your edited plan?`
      : `${REPAIRED_CONTRACT} Build your edited plan for ${unit}?`;
  }
  return unit === null ? "Approve the code plan?" : `Approve the code plan for ${unit}?`;
}

// The questions file is the record of what was asked and answered. The engine
// writes it; the person may write their answer after `[Answer]:` in edit mode.
// A plan built with plan approval off asked nothing, so its record says so.
const ANSWER_HERE_INTRO = [
  "AI-DLC writes this file when it asks you to approve the plan. To answer here",
  "instead of in chat, write your answer after `[Answer]:` and tell me in chat when you are done.",
];
const BUILT_WITHOUT_ASKING_INTRO = [
  "AI-DLC built this plan without asking because plan approval is off for this",
  "piece of work. This file is the record and asks nothing; to look at a plan",
  "before it is built, ask in chat.",
];

function questionsFileContent(
  question: string,
  view: PlanApprovalAskTargetView,
  choices: readonly string[],
  fingerprint: string,
  plannedSource: string,
  answer: string,
  intro: readonly string[] = ANSWER_HERE_INTRO,
): string {
  return [
    "# Code Generation Plan Approval",
    "",
    ...intro,
    "",
    "## Plan Approval",
    "",
    question,
    "",
    ...planLines(view.summary, view.plan_path),
    `Test instructions: ${view.instructions_path}`,
    "",
    `[Approval Fingerprint]: ${fingerprint}`,
    `[Planned Source]: ${plannedSource}`,
    "",
    ...choices.map((choice, index) => `- ${String.fromCharCode(65 + index)}. ${choice}`),
    "",
    `[Answer]:${answer ? ` ${answer}` : ""}`,
    "",
  ].join("\n");
}

// One plan as its question shows it: the summary lines, then its path.
function planLines(summary: readonly string[], planPath: string): string[] {
  return [...summary.map((line) => `- ${line}`), "", `Full plan: ${planPath}`];
}

// --- The question box (Claude Code) -------------------------------------------
//
// Claude Code's question box shows only what the agent put in it, and agents
// left the plan's lines out. Its PreToolUse hook (the guard-tool-call row) puts
// them under the agent's own question, from the engine's open question, and the
// human-turn hook takes them off again, so every record reads the box as the
// agent asked it.

// Claude Code 2.1.358 shows a box's question of this many characters whole. A
// longer one, past about 2,000, it refuses, and no box opens.
const BOX_QUESTION_MAX_CHARS = 2000;

interface BoxQuestion {
  entry: Record<string, unknown>;
  question: string;
  picker: PlanApprovalPickerQuestion;
}

// The one question an AskUserQuestion input asks, single-choice, with readable labels.
function singleBoxQuestion(toolInput: unknown): BoxQuestion | null {
  if (toolInput === null || typeof toolInput !== "object") return null;
  const questions = (toolInput as Record<string, unknown>).questions;
  if (!Array.isArray(questions) || questions.length !== 1) return null;
  const entry = questions[0];
  if (entry === null || typeof entry !== "object") return null;
  const { question, options, multiSelect } = entry as Record<string, unknown>;
  if (typeof question !== "string" || multiSelect === true || !Array.isArray(options)) return null;
  const labels = options.map((option) =>
    option !== null && typeof option === "object" ? (option as Record<string, unknown>).label : null);
  if (labels.length === 0 || !labels.every((label): label is string => typeof label === "string")) return null;
  return { entry: entry as Record<string, unknown>, question, picker: { question, options: labels, severalPicks: false } };
}

// The line the plan question owes a refused request to turn plan approval off
// (planApprovalOffLineOwed), picked once for the note and the box:
// PLAN_APPROVAL_OFF_AFTER_SHOWN_LINE; while a team's strict Guard Policy held in memory keeps plan approval
// on, the setter's own sentence for that lock, since their word cannot build
// it without asking. None when the policy cannot be read. With `owedOnly`
// false, the line whether or not it is still owed, to read back a box that showed it.
function planApprovalOffLine(projectDir: string, shownAt: string | undefined, owedOnly = true): string | null {
  if (owedOnly && !planApprovalOffLineOwed(projectDir, shownAt)) return null;
  try {
    const strict = resolveGuardPolicy(projectDir).memoryStrict;
    return strict === null ? PLAN_APPROVAL_OFF_AFTER_SHOWN_LINE : planApprovalMemoryLockRefusal(strict.path);
  } catch {
    return null;
  }
}

// What goes under the question, in the order boxText tries them: one plan's
// lines, else its path only. Several Units always get each Unit's name and
// path, never the summaries: the box does not scroll, and a short window (an
// editor's terminal panel) would show the last plan alone, as if it were the
// only one. The lines under the summary (the repos the plans name, the source
// that already changed) are in each, said once. The line a refused request to
// turn plan approval off is owed ends each, and is the last try alone: on
// Claude Code the box says it, not the agent (planApprovalAskDirective).
function boxAdditions(projectDir: string, record: PlanApprovalAskRecord, line: string | null): string[] {
  const views = record.targets.map((target) => targetView(projectDir, target.unit));
  const under = underSummary(projectDir, views.map((view) => view.unit), changedBeforeApprovalLine(projectDir));
  const several = views.length > 1;
  const owed = line ? [line] : [];
  return [...(several ? [false] : [true, false]).map((summaries) => [
    ...views.flatMap((view, index) => [
      ...(index > 0 ? [""] : []),
      ...(several ? [view.unit ?? ""] : []),
      ...(!summaries
        ? [`Full plan: ${view.plan_path}`]
        : planLines([...view.summary, ...under], view.plan_path)),
    ]),
    ...(under.length > 0 && !summaries ? ["", ...under] : []),
    ...(line ? ["", ...owed] : []),
  ].join("\n")), ...owed];
}

// A line of the plan's own (a summary line, its path, the lines under its summary).
const PLAN_LINE_RE = /^(?:- |Full plan: |Already changed before you approved|Names files in |These plans name files in )/;

// The question with the additions under it, less the plan's lines its text
// already shows: Step 3 asks the agent to show them, and an agent may put them
// in the question itself. Null when it shows them all, or nothing fits the box.
// `owed` is the line the additions end with for a refused request, if any.
function boxText(question: string, additions: readonly string[], owed: string | null = null): string | null {
  for (const added of additions) {
    const engines = (line: string): boolean => PLAN_LINE_RE.test(line) || line === owed;
    const lines = added.split("\n")
      .filter((line) => !engines(line) || !question.includes(line.replace(/^(?:- |Full plan: )/, "")));
    if (!lines.some(engines)) return null;
    const text = `${question}\n\n${lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "")}`;
    if (text.length <= BOX_QUESTION_MAX_CHARS) return text;
  }
  return null;
}

// `read` run on the work the hook payload's chat is on, picked by the payload's
// session as the guards pick it (enterHookWorkflow); null where the hooks stand
// outside that work (hookStandsOutside), so a box never shows, or reads back,
// another work's plan.
function forPayloadChat<T>(projectDir: string, session: unknown, read: () => T | null): T | null {
  const workflow = enterHookWorkflow(projectDir, session);
  try {
    return hookStandsOutside(workflow) ? null : read();
  } finally {
    workflow.restore();
  }
}

/**
 * The AskUserQuestion input with each asked plan's lines under the question,
 * when it asks the open, unanswered code plan question of this chat's work
 * alone (a single-choice box offering its choices, the readers'
 * pickerAsksThisQuestion); null for any other box and on any failure, so the
 * box goes out as the agent wrote it.
 */
export function planQuestionBoxInput(
  projectDir: string,
  toolInput: unknown,
  session: unknown,
): Record<string, unknown> | null {
  try {
    const box = singleBoxQuestion(toolInput);
    if (box === null) return null;
    return forPayloadChat(projectDir, session, () => {
      const open = currentPlanApprovalAsk(projectDir);
      if (open === null || !pickerAsksThisQuestion(box.picker, open.record)) return null;
      const line = open.record.mode === "ask" ? planApprovalOffLine(projectDir, open.record.issuedAt) : null;
      const text = boxText(box.question, boxAdditions(projectDir, open.record, line), line);
      return text === null ? null : { ...(toolInput as Record<string, unknown>), questions: [{ ...box.entry, question: text }] };
    });
  } catch {
    return null;
  }
}

/**
 * A PostToolUse payload of the box planQuestionBoxInput filled, with the
 * question as the agent asked it, in the input, the result and the keys of its
 * answers and notes; any other payload, and on any failure, as it was given.
 * Read against the record even once answered, as another chat may have answered
 * it while the box was open.
 */
export function planQuestionBoxAsAsked(projectDir: string, payload: string): string {
  // ponytail: the lines are read again from disk, so when the plan's Summary or
  // the source changes while the box is open the box's text stays on the record
  // (the pick still records); and an agent question that already holds the lines
  // after a blank line is recorded as the text before them, the shortest
  // question that rebuilds the box. Keep what was shown if that ever matters.
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown> | null;
    if (parsed === null || parsed.hook_event_name !== "PostToolUse" || parsed.tool_name !== "AskUserQuestion") return payload;
    const box = singleBoxQuestion(parsed.tool_input);
    if (box === null) return payload;
    const shown = box.question;
    const asked = forPayloadChat(projectDir, parsed.session_id, () => {
      const open = currentPlanApprovalAsk(projectDir, "all");
      if (open === null || !pickerAsksThisQuestion(box.picker, open.record)) return null;
      // With the owed line and without it: a turn of theirs in another chat may have spent it while the box was open.
      const both = [planApprovalOffLine(projectDir, open.record.issuedAt, false), null]
        .map((line) => ({ line, additions: boxAdditions(projectDir, open.record, line) }));
      // The agent's question ends where a blank line starts what the box added;
      // every place one starts, as its own question may end in a line break.
      return [...shown.matchAll(/(?=\n\n)/g)]
        .map((match) => shown.slice(0, match.index))
        .find((question) => both.some(({ line, additions }) => boxText(question, additions, line) === shown)) ?? null;
    });
    if (asked === null) return payload;
    const swap = (entry: unknown): unknown =>
      entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).question === shown
        ? { ...(entry as Record<string, unknown>), question: asked }
        : entry;
    const rekey = (map: unknown): unknown =>
      map !== null && typeof map === "object" && !Array.isArray(map)
        ? Object.fromEntries(Object.entries(map).map(([key, value]) => [key === shown ? asked : key, value]))
        : map;
    const result = (response: unknown): unknown => {
      if (response === null || typeof response !== "object" || Array.isArray(response)) return response;
      const own = response as Record<string, unknown>;
      return {
        ...own,
        ...(Array.isArray(own.questions) ? { questions: own.questions.map(swap) } : {}),
        ...("answers" in own ? { answers: rekey(own.answers) } : {}),
        ...("annotations" in own ? { annotations: rekey(own.annotations) } : {}),
      };
    };
    const input = parsed.tool_input as Record<string, unknown>;
    return JSON.stringify({
      ...parsed,
      tool_input: { ...input, questions: [swap(box.entry)] },
      ...("tool_response" in parsed ? { tool_response: result(parsed.tool_response) } : {}),
    });
  } catch {
    return payload;
  }
}

// --- A stage gate's own lines in the question box (Claude Code) ---------------
//
// The agent retold a gate's lines for the person beside the box, and opened the
// box before it said what the stage produced. On every Claude Code entry the
// box that asks a stage's approval shows the gate's line of what the stage
// produced under the agent's question (openGateProducedLine in
// aidlc-orchestrate.ts); the step still carries that line. The gate's other
// lines go in the box only on the interactive CLI, unattended aside: there the
// gate step keeps them for the chat (prepareEmission), the box shows them after
// that line, its answer takes them off the list, and the shell and Stop hooks
// show a kept line beside the box. Elsewhere the step carries them as before.
export function gateNoticesInBox(projectDir: string): boolean {
  return runtimeHarnessName(projectDir) === "claude" && process.env.CLAUDE_CODE_ENTRYPOINT === "cli" &&
    process.env.AIDLC_UNATTENDED !== "1";
}

// Which of the chat's marked lines a hook shows the person itself, so that no
// step hands them out: all of them where the box carries a gate's lines; on
// Codex, whose terminal draws a hook's `systemMessage` under the command, only the one on
// what a cut step goes without, where the engine left it to the hook (inCodexTerminal);
// null where a step carries them all.
export function linesAHookShows(projectDir: string): { lead?: string } | null {
  if (gateNoticesInBox(projectDir)) return {};
  return runtimeHarnessName(projectDir) === "codex" && process.env.AIDLC_UNATTENDED !== "1"
    ? { lead: MESSAGES_LEFT_OUT_LEAD }
    : null;
}

// Whether this chat runs in Codex's terminal, the one front of Codex where a
// hook's line was seen drawn: the first line of Codex's own record of this very
// thread names its originator, codex-tui there on 0.179.0 and 0.180.0. Read
// only, as far as CODEX_SESSION_RECORD_MAX_BYTES in aidlc-lib.ts; any other name,
// no record or any doubt is not the terminal, so a wrong reading costs the hook
// and never the line.
export function inCodexTerminal(session: string | null | undefined): boolean {
  try {
    const thread = validSessionId(session ?? undefined);
    const rollout = thread === null ? null : codexRolloutPath(thread);
    const line = rollout === null ? null : firstLine(rollout, 1024 * 1024);
    const entry = line === null ? null : JSON.parse(line) as
      { type?: unknown; payload?: { id?: unknown; originator?: unknown } | null } | null;
    return entry?.type === "session_meta" && entry.payload?.id === thread && entry.payload.originator === "codex-tui";
  } catch {
    return false;
  }
}

// Room kept for the agent's own question when the gate step is written, before
// the question exists (126 recorded interactive gate questions ran 30 to 77
// characters). Of the gate's lines, in order, each whole one that fits beside
// it goes to the box; the rest stay on the step, said before the question.
// `beside` is what that question holds on top of its own words (a Unit's holds
// the whole check command).
const GATE_QUESTION_ROOM = 500;
export function gateLinesThatFit(lines: readonly string[], beside = 0): string[] {
  let left = BOX_QUESTION_MAX_CHARS - GATE_QUESTION_ROOM - beside;
  return lines.filter((line) => {
    if (line.length + 2 > left) return false;
    left -= line.length + 2;
    return true;
  });
}

// Said once per project (addNoGitLine in aidlc-orchestrate.ts), counted when a
// written step or the box's answer carried it; kept for a box is not said.
export const NO_GIT_LINE =
  "This project has no git, so AI-DLC can't undo the changes it makes to your files; " +
  "to get an undo, run `git init` and commit them.";
const NO_GIT_SAID_FILE = "no-git-said";
export function noGitLineSaid(projectDir: string): boolean {
  return existsSync(join(sessionsDir(projectDir), NO_GIT_SAID_FILE));
}
export function writeNoGitLineSaid(projectDir: string): void {
  try {
    const dir = sessionsDir(projectDir);
    assertNoSymlinkInChainOrThrow(projectDir, relative(projectDir, dir));
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, NO_GIT_SAID_FILE), `${isoTimestamp()}\n`);
  } catch {
    // Unrecorded: the next gate says it once more.
  }
}

// The box asks the approval of a stage: it offers the gate's own "Approve" and
// "Request Changes" (the stage protocol keeps both labels in English; the
// composer's plan question offers Approve, Edit the plan, Reject), while exactly
// one stage awaits approval and no plan change is in flight (composeGateOpen).
function asksOpenGate(projectDir: string, box: BoxQuestion, state: string): boolean {
  return APPROVAL_GATE_CHOICES.every((label) => box.picker.options?.includes(label)) &&
    parseCheckboxes(state).filter((line) => line.state === "awaiting-approval").length === 1 &&
    !composeGateOpen(projectDir);
}

// asksOpenGate for a box of this chat's work: the hook reads what the stage
// produced only for such a box, so no other box loads the engine for it.
export function gateBoxAsked(projectDir: string, toolInput: unknown, session: unknown): boolean {
  try {
    const box = singleBoxQuestion(toolInput);
    if (typeof session !== "string" || session === "" || box === null) return false;
    return forPayloadChat(projectDir, session, () => {
      const state = runStateContent(projectDir);
      return state !== null && asksOpenGate(projectDir, box, state);
    }) ?? false;
  } catch {
    return false;
  }
}

// A box that asks one of the engine's own questions whose exact text a reader
// matches: the code plan question, a protected Construction question, or a
// question the agent logged. A box that would add lines leaves it as written.
function engineQuestionBox(projectDir: string, session: string, question: string): boolean {
  return currentPlanApprovalAsk(projectDir) !== null || readProtectedQuestion(projectDir, session) !== null ||
    boxQuestionId(projectDir, session, question) !== null;
}

// The Unit whose approval this chat's open question asks for (its Construction
// checkpoint). A batch's approval is a question of the same kind over several Units.
function unitQuestion(projectDir: string, session: string): string | null {
  const open = readProtectedQuestion(projectDir, session);
  return open?.kind === "checkpoint-approval" && open.target.kind === "unit" && typeof open.target.unit === "string"
    ? open.target.unit : null;
}

// The Unit a box asks the approval of: this chat's open question, in a box that
// offers its choices, each read as the answer's reader reads one. A further choice
// the agent put beside them closes nothing: the answer to any box of this chat is
// kept as that question's reply (recordProtectedHumanResponse).
function unitAsked(projectDir: string, session: string, box: BoxQuestion): string | null {
  return APPROVAL_GATE_CHOICES.every((choice) => box.picker.options?.some((label) => isOneOfChoices(label, [choice])))
    ? unitQuestion(projectDir, session) : null;
}

/**
 * What the hook answers to the box of a Unit's checkpoint, worked out as the box
 * opens (unitQuestionLine), so the same question shown again has it again: one of
 * two. `updatedInput` is the box with the line of what a plain Approve leaves open
 * under the agent's question; nothing matches that question's text
 * (askConstructionCheckpoint records none), so the answer keeps the box as shown.
 * `refusal` is what the agent is told where the two do not fit. The review brief
 * left the line to the box, so it is not dropped: the agent hears how many
 * characters the line leaves its question, never under 500 and the check command
 * (unitLineGoesInBox). Null for any other box and on any failure, so the box goes
 * out as the agent wrote it.
 */
export function unitQuestionBoxAnswer(
  projectDir: string,
  toolInput: unknown,
  session: unknown,
): { updatedInput: Record<string, unknown> } | { refusal: string } | null {
  try {
    const box = singleBoxQuestion(toolInput);
    if (box === null || typeof session !== "string" || session === "") return null;
    return forPayloadChat(projectDir, session, () => {
      const unit = unitAsked(projectDir, session, box);
      if (unit === null) return null;
      // Loaded only for a Unit's own box.
      const { unitLineGoesInBox, unitQuestionLine } = require("./aidlc-review-brief.ts") as typeof import("./aidlc-review-brief.ts");
      const { line } = unitQuestionLine(projectDir, unit);
      // An answered box comes back to the agent as shown, so its next question may hold the line already.
      if (line === null || box.question.includes(line) || !unitLineGoesInBox(projectDir, line)) return null;
      const under = `\n\n${line}`;
      const room = BOX_QUESTION_MAX_CHARS - under.length;
      if (box.question.length > room) {
        // Two questions in one box, or other choices, would go out with no line at all.
        return {
          refusal: `With the open review points this question is too long for one box. Ask one question of at most ${room} characters, ` +
            "with the same choices; say the rest in the chat.",
        };
      }
      // On the person's screen from here on: marked now, as none of AI-DLC's hooks runs on Esc (gateNoticeBoxInput).
      changeShownPersonLines(projectDir, session, (shown) => [...shown, line]);
      return { updatedInput: { ...(toolInput as Record<string, unknown>), questions: [{ ...box.entry, question: box.question + under }] } };
    });
  } catch {
    return null;
  }
}

// The answer to a Unit's own box that showed its line: the kept copy comes off the
// chat's list, so the turn's end does not show it again.
function unitLineShown(projectDir: string, toolInput: unknown, session: unknown): void {
  const box = singleBoxQuestion(toolInput);
  if (box === null || typeof session !== "string" || session === "") return;
  if (!box.question.split("\n\n").some(isOpenPointsLine)) return;
  forPayloadChat(projectDir, session, () => unitAsked(projectDir, session, box) === null ? null : takeUnitLine(projectDir, session));
}

// The kept copy of the line of a Unit's question, off the chat's list from now on.
function takeUnitLine(projectDir: string, session: string): string | null {
  return pendingPersonLines(projectDir, session, { replyOnly: true, tool: "only", which: isOpenPointsLine }).take()[0] ?? null;
}

/**
 * The kept line of this chat's open Unit question, for the stop that ends the
 * turn on a run of refusals of its box, and off the list from now on. An approval
 * typed next answers that question, and nothing would say the line after it. The
 * chat's other kept lines wait as they did. Null when there is none.
 */
export function unitLineForStop(projectDir: string, session: unknown): string | null {
  if (typeof session !== "string" || session === "") return null;
  return forPayloadChat(projectDir, session, () => {
    const line = takeUnitLine(projectDir, session);
    // Claude Code's hook reference says a stop's words stay in the conversation; no chat has shown it (2.1.358), so the
    // agent gets the line once more with the person's next message.
    if (line !== null && stillToSay(projectDir, session)(line)) changeShownPersonLines(projectDir, session, (shown) => [...shown, line]);
    return line !== null && stillToSay(projectDir, session)(line) ? line : null;
  });
}

// A line kept for the reply that may still be said: a Unit's own line is about
// the Approve still to come, so not once its question is answered or gone.
const stillToSay = (projectDir: string, session: string) => (line: string): boolean =>
  !isOpenPointsLine(line) || unitQuestion(projectDir, session) !== null;

// The box and what goes under it, when it is one single-choice question while a
// stage awaits approval, and none of the engine's own questions whose text a
// reader matches (engineQuestionBox):
// the line of what the stage produced (`produced`, read for a box that asks the
// gate, gateBoxAsked) unless the agent's question holds it, then, on the
// interactive CLI, the chat's kept lines and the lines kept for the reply
// (markedLinesMessage), which the answer takes.
function gateNoticeLines(
  projectDir: string,
  toolInput: unknown,
  session: unknown,
  produced?: (state: string) => string | null,
): { box: BoxQuestion; produced: string[]; lines: string[]; said: () => void; reply: string[]; take: () => void } | null {
  if (typeof session !== "string" || session === "") return null;
  const box = singleBoxQuestion(toolInput);
  if (box === null) return null;
  return forPayloadChat(projectDir, session, () => {
    const state = runStateContent(projectDir);
    if (state === null || !parseCheckboxes(state).some((line) => line.state === "awaiting-approval")) return null;
    if (engineQuestionBox(projectDir, session, box.question)) return null;
    let line: string | null = null;
    try {
      line = produced !== undefined && asksOpenGate(projectDir, box, state) ? produced(state) : null;
    } catch {
      // The box as it would be without it.
    }
    const own = line !== null && !box.question.includes(line) ? [line] : [];
    const none = { lines: [], said: () => {}, take: () => [] };
    const inBox = gateNoticesInBox(projectDir);
    // What the box as answered showed was said, whatever stands in the list since.
    const over = buildOfferOver(projectDir);
    const kept = inBox
      ? pendingPersonLines(projectDir, session, { ordinaryOnly: true, over: (line) => !box.question.includes(line) && over(line) })
      : none;
    const reply = inBox
      ? pendingPersonLines(projectDir, session, { replyOnly: true, tool: "only", which: stillToSay(projectDir, session) })
      : none;
    return own.length === 0 && kept.lines.length === 0 && reply.lines.length === 0
      ? null
      : { box, produced: own, lines: kept.lines, said: kept.said, reply: reply.lines, take: () => void reply.take() };
  });
}

// The question as the box shows it: the line of what the stage produced, the
// gate's lines and the lines kept for the reply after them, when they fit. The
// line of what the stage produced gives way first: past the room the box is
// the one shown without it (the gate's lines and the reply lines), then that
// line with the gate's lines alone, then the gate's lines alone, the reply
// lines waiting for the Stop hook. Null when the gate's own do not fit, or when
// there is nothing else and the reply lines do not fit, so the box goes out as
// written and the lines wait.
function boxQuestionWithLines(found: NonNullable<ReturnType<typeof gateNoticeLines>>): string | null {
  const variants = found.produced.length > 0 ? [found.produced, []] : [[]];
  for (const produced of found.reply.length > 0 ? variants : []) {
    const all = [found.box.question, ...produced, ...found.lines, ...found.reply].join("\n\n");
    if (all.length <= BOX_QUESTION_MAX_CHARS) return all;
  }
  for (const produced of variants) {
    const own = [found.box.question, ...produced, ...found.lines].join("\n\n");
    if (own.length <= BOX_QUESTION_MAX_CHARS) return produced.length + found.lines.length > 0 ? own : null;
  }
  return null;
}

// The box with the lines under the agent's question when they fit; null
// otherwise, so it goes out as written and the lines wait. Those it holds are
// marked as shown (changeShownPersonLines) and go on waiting for its answer: it is
// marked now because none of AI-DLC's hooks runs on Esc, and the person's own words come after it.
export function gateNoticeBoxInput(
  projectDir: string,
  toolInput: unknown,
  session: unknown,
  produced?: (state: string) => string | null,
): Record<string, unknown> | null {
  try {
    const found = gateNoticeLines(projectDir, toolInput, session, produced);
    const question = found === null ? null : boxQuestionWithLines(found);
    if (found === null || question === null) return null;
    const held = [...found.lines, ...found.reply].filter((line) => question.includes(line));
    changeShownInChat(projectDir, session, (shown) => [...shown, ...held]);
    return { ...(toolInput as Record<string, unknown>), questions: [{ ...found.box.entry, question }] };
  } catch {
    return null;
  }
}

// A Unit's box that comes back answered while its line still waits did not hold it (another hook replaced the box), so
// it is no line shown. One shown before the box opened, too long for it, waits no more and stays so.
function unitLineUnseen(projectDir: string, box: BoxQuestion | null, session: unknown): void {
  if (box === null || typeof session !== "string" || session === "") return;
  forPayloadChat(projectDir, session, () =>
    unitAsked(projectDir, session, box) !== null &&
      pendingPersonLines(projectDir, session, { replyOnly: true, tool: "only", which: isOpenPointsLine }).lines.length > 0
      ? changeShownPersonLines(projectDir, session, (shown) => shown.filter((line) => !isOpenPointsLine(line))) : null);
}

function changeShownInChat(projectDir: string, session: unknown, change: (shown: string[]) => string[]): void {
  if (typeof session !== "string") return;
  forPayloadChat(projectDir, session, () => changeShownPersonLines(projectDir, session, change));
}

// The answer to a box gateNoticeBoxInput filled (its question ends with the
// kept lines): they are said, so they come off the chat's list. One that still
// waits and that the box does not hold was seen by nobody (another hook replaced
// the box), so it is no line shown.
export function gateNoticeBoxShown(projectDir: string, payload: string): void {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown> | null;
    if (parsed === null || parsed.hook_event_name !== "PostToolUse" || parsed.tool_name !== "AskUserQuestion") return;
    // What the box showed was said, whether or not its lines are still kept (they age out).
    const shown = gateNoticesInBox(projectDir) ? singleBoxQuestion(parsed.tool_input) : null;
    if (shown?.question.split("\n\n").slice(1).includes(NO_GIT_LINE)) writeNoGitLineSaid(projectDir);
    // Off the interactive CLI no gate line was kept for a box: nothing to take.
    if (!gateNoticesInBox(projectDir)) return;
    unitLineShown(projectDir, parsed.tool_input, parsed.session_id);
    unitLineUnseen(projectDir, shown, parsed.session_id);
    const found = gateNoticeLines(projectDir, parsed.tool_input, parsed.session_id);
    if (found === null) return;
    const unseen = [...found.lines, ...found.reply].filter((line) => !found.box.question.includes(line));
    if (unseen.length > 0) changeShownInChat(projectDir, parsed.session_id, (shown) => shown.filter((line) => !unseen.includes(line)));
    const ends = (lines: readonly string[]): boolean => {
      const tail = ["", ...lines].join("\n\n");
      return lines.length > 0 && found.box.question.endsWith(tail) && found.box.question.length > tail.length;
    };
    if (found.reply.length > 0 && ends([...found.lines, ...found.reply])) {
      found.said();
      found.take();
    } else if (ends(found.lines)) {
      found.said();
    }
  } catch {
    // The lines stay for the next step.
  }
}

// --- The plan question's box names what a custom plan skips (Claude Code) -----
//
// The plan check's line for a custom plan (skippedNote in aidlc-graph.ts)
// reached the person only when the agent passed it on, and once it did not. The
// box the chat that asked for the plan opens before it answers shows the line
// under the agent's question, from the plan the composer record keeps; the step
// still tells the agent to say it, so it can be read twice, never missed in the
// box. It is bound by what is on record (the kept plan and when it was kept, the
// chat its request names, that chat's replies), never by what the question or
// its choices say, and the answer keeps the box as shown, as a stage gate's
// does: nothing matches this question's text.

// A box that can be the plan question's: one single-choice question in a chat
// whose plan question for new work is open, so the record of the composer's
// plan is loaded only for such a box.
export function composedPlanBoxAsked(projectDir: string, toolInput: unknown, session: unknown): boolean {
  try {
    return typeof session === "string" && singleBoxQuestion(toolInput) !== null &&
      openPlanQuestion(projectDir, session) !== null;
  } catch {
    return false;
  }
}

// The box with the kept plan's line under the agent's question, after a blank
// line, when the chat its request names asks it and has not replied since the
// plan was kept (a box's answer is a reply), it is none of the engine's own
// questions (engineQuestionBox), and it fits; null otherwise, and on any failure.
// The payload's chat is pinned as the other boxes pin it, but one standing
// outside the selected work is not turned away: it may be asking for new work
// beside it.
export function composedPlanBoxInput(
  projectDir: string,
  toolInput: unknown,
  session: unknown,
  kept: { request: string; at: string; note: string } | null,
): Record<string, unknown> | null {
  try {
    const box = singleBoxQuestion(toolInput);
    if (box === null || kept === null || typeof session !== "string") return null;
    if (planQuestionWindow(projectDir, kept.request)?.chat !== session || !noReplySince(projectDir, session, kept.at)) {
      return null;
    }
    const workflow = enterHookWorkflow(projectDir, session);
    try {
      if (engineQuestionBox(projectDir, session, box.question)) return null;
    } finally {
      workflow.restore();
    }
    const question = `${box.question}\n\n${kept.note}`;
    return question.length > BOX_QUESTION_MAX_CHARS
      ? null
      : { ...(toolInput as Record<string, unknown>), questions: [{ ...box.entry, question }] };
  } catch {
    return null;
  }
}

// The hook's line for the chat's marked lines, where the host draws a hook's
// line to the person: taken off the chat's waiting lines first, so they are
// shown once and no step hands them out; the agent hears of them with the
// person's next message (changeShownPersonLines). The shell hook shows the ordinary ones
// (a move forward's; on Codex what a cut step goes without, linesAHookShows) under
// the call that made them; one kept for the reply (a
// landing settled by hand, a plan closed) waits for the call that ends the turn
// in a question (showReplyLinesWithThisCall), the gate's or a Unit's box, or the Stop hook on
// a stop that ends the turn (`reply`), as the person may be away until then.
// Finished work still owes its lines, so only a chat that has not joined this
// work stands aside. Null when there are none or they could not be taken; they
// wait for the next call.
export function markedLinesMessage(
  projectDir: string,
  session: unknown,
  { reply = false }: { reply?: boolean } = {},
): string | null {
  const shown = typeof session === "string" && session !== "" ? linesAHookShows(projectDir) : null;
  if (typeof session !== "string" || shown === null) return null;
  try {
    const workflow = enterHookWorkflow(projectDir, session);
    let taken: string[] = [];
    try {
      if (!conversationHasNotJoined(workflow)) {
        taken = pendingPersonLines(projectDir, session, {
          [reply ? "replyOnly" : "ordinaryOnly"]: true, tool: "only", ...shown,
        }).take({ shown: reply ? stillToSay(projectDir, session) : () => true });
        // One that may no longer be said is off the list all the same.
        if (reply) taken = taken.filter(stillToSay(projectDir, session));
      }
    } finally {
      workflow.restore();
    }
    return taken.length === 0 ? null : `${JSON.stringify({ systemMessage: taken.join("\n") })}\n`;
  } catch {
    return null;
  }
}

// The person's own answer on the `[Answer]:` line, as the file's instructions
// invite ("write your answer after `[Answer]:` and tell me in chat when you
// are done"). Empty when they
// have written nothing there, and never the engine's own recorded answer.
function answerWrittenInFile(questions: string): string {
  const line = /^\[Answer\]:[ \t]*(.*)$/m.exec(questions);
  return line === undefined || line === null ? "" : line[1].trim();
}

// The line as the person left it, kept on the answer's record before the
// engine writes its own mark over it. A line that is exactly a mark the engine
// wrote is left out: the mark of the answer on record for this plan, either
// choice's mark while the person edits the files (choosing to edit withdraws
// the recorded answer and leaves its mark on the line), and "Plan approval off"
// on a plan built without asking. A choice the file lists, copied onto the line
// before an answer is recorded, is theirs like any other words.
function answerLineAsFound(
  questions: string,
  recorded: PlanApprovalAskResult["choice"] | undefined,
  editing: boolean,
): string {
  const line = answerWrittenInFile(questions);
  const engineWrote = line === PLAN_APPROVAL_OFF_ANSWER ||
    (line === APPROVED_ANSWER && (recorded === "approve" || editing)) ||
    (line === CHANGES_ANSWER && (recorded === "request-changes" || editing));
  return engineWrote ? "" : line;
}

// The same question, with only the person's written answer differing from what
// the engine would write now: the question stands, so their words stay.
function onlyTheirAnswerDiffers(onDisk: string, template: string): boolean {
  if (!onDisk.trim() || !answerWrittenInFile(onDisk)) return false;
  const blank = (text: string) => text.replace(/^\[Answer\]:[ \t]*.*$/gm, "[Answer]:");
  return blank(onDisk) === blank(template);
}

// --- Routing: plan, ask, or build --------------------------------------------

type TargetState =
  | { unit: string | null; kind: "approved" }
  | { unit: string | null; kind: "skip" }
  | { unit: string | null; kind: "ask"; repaired: boolean; approvedBefore: boolean }
  | { unit: string | null; kind: "plan" | "revise" | "repair"; note?: string; feedback?: string };

function intentIdFor(projectDir: string): string {
  try {
    const state = readFileSync(stateFilePath(projectDir), "utf-8");
    const marker = readActiveDirectiveMarker(projectDir, state);
    if (marker?.version === 2) return marker.intent_uuid ?? "bare-space";
  } catch {
    // Fall through to the registry.
  }
  return activeIntentUuid(projectDir) ?? "bare-space";
}

/** A code-generation beat that plans or builds, as opposed to a gate or checkpoint beat. */
export function isPlanApprovalBeat(directive: Directive): directive is RunStageDirective | InvokeSwarmDirective {
  if (directive.kind === "run-stage") {
    return directive.stage === STAGE &&
      directive.swarm_settled !== true &&
      directive.gate_only !== true &&
      directive.build_settled !== true &&
      directive.construction_checkpoint === undefined &&
      directive.swarm_checkpoint === undefined &&
      directive.construction_policy?.completion_only !== true &&
      directive.legacy_plan_approval_choices === undefined;
  }
  return directive.kind === "invoke-swarm" &&
    (directive.stage ?? STAGE) === STAGE &&
    directive.legacy_plan_approval_choices === undefined;
}

/**
 * The record folder of each plan a step that has the agent write a plan names
 * (stage-level, a Unit's, each Unit of a parallel batch), which
 * prepareRecordFolders makes when the step is published: while the plan waits
 * the plan-approval guard refuses a shell command it cannot read as a record
 * write (a folder in a variable, python, `cmd /c mkdir`).
 */
export function planRecordFolders(projectDir: string, directive: Directive): string[] {
  if (!isPlanApprovalBeat(directive) || directive.plan_approval === undefined) return [];
  const units = directive.kind === "run-stage"
    ? directive.plan_approval.status === "approved" ? [] : [directive.unit ?? null]
    : (directive.plan_approval.units ?? []).map((target) => target.unit);
  const folders: string[] = [];
  for (const unit of units) {
    // A name that is no Unit (the `{unit-name}` placeholder among them) gets no folder.
    try {
      codeGenerationTargetId({ unit });
    } catch {
      continue;
    }
    folders.push(codeGenerationRecordDir(projectDir, unit));
  }
  return folders;
}

/**
 * A rejected gate (the Code Generation completion gate, a Unit checkpoint, or a
 * swarm batch checkpoint) starts a new attempt, so the approval before it no
 * longer counts. While the plan is still exactly the one the rejected build
 * started on (the one approved before, or the revision a lowered fence built for
 * their previous change request), the person's rejection is the change to make:
 * the plan is revised first, and the engine asks about the revised plan, never
 * about the one they just sent back.
 *
 * A stage jump or a Redo (`rejectionIsFreshAttempt`) keeps the plan available
 * for approval as it stands. Its reopen notice is not a change request, and an
 * unchanged plan would otherwise be sent back on every round.
 */
function rejectionRevision(projectDir: string, unit: string | null, intentId: string): { feedback?: string } | null {
  // Read from the audit trail, not the active directive: `next` routes before
  // it publishes, so the marker may still name the checkpoint that was rejected.
  let targetId: string;
  let runFloor: string;
  try {
    const state = readFileSync(stateFilePath(projectDir), "utf-8");
    targetId = codeGenerationTargetId({ unit });
    runFloor = latestMainWorkflowStageRunFloorForProject(
      projectDir, STAGE,
      getField(state, "Construction Iteration")?.trim() === "unit-major" ||
        getField(state, "Construction Checkpoints") === "enabled",
      unit ?? undefined,
    );
  } catch {
    return null;
  }
  const floor = /^GATE_REJECTED:(.+)#\d+$/.exec(runFloor);
  if (floor === null) return null;
  const rows = readAuditShardEvents(projectDir);
  const rejection = rejectionAtRunFloor(rows, STAGE, unit ?? undefined, runFloor);
  if (rejection !== undefined && rejectionIsFreshAttempt(rejection.block)) return null;
  const closed = rejection ? attemptRejectionClosed(projectDir, rows, rejection, unit) : null;
  const dir = codeGenerationRecordDir(projectDir, unit);
  const plan = readText(join(dir, PLAN_FILE));
  const instructions = readText(join(dir, INSTRUCTIONS_FILE));
  const read = readTestingContract(plan);
  if ("defect" in read) return null;
  const unrevised = stalePlanApprovalReceiptsForTarget(projectDir, intentId, targetId, runFloor).some((receipt) =>
    planAsSentBack(plan, instructions, read.contract.contract_sha256, receipt, closed ?? receipt.runFloor));
  if (!unrevised) return null;
  const feedback = rejection
    ? (auditBlockField(rejection.block, "Feedback") ?? auditBlockField(rejection.block, "Reason"))?.trim()
    : undefined;
  const said = [feedback, rejection ? wordsSinceRejection(projectDir, rejection) : null]
    .filter((part): part is string => !!part).join("\n");
  return said ? { feedback: said } : {};
}

// What the person said after the rejection, in the chat that asked for it. A
// bare Request Changes is recorded as it was picked, and their answer to "What
// should change?" comes after it, on no decision; it is this revision's change
// all the same. personsGateReply reads it, from the last decision on: this
// rejection. The chat is the one the pick's own turn names on the record, which
// lasts; the message store drops a used message after a day.
function wordsSinceRejection(projectDir: string, rejection: { block: string }): string | null {
  const id = auditBlockField(rejection.block, "Message Id");
  if (id === null) return null;
  const turn = readAuditShardEvents(projectDir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Message Id") === id);
  const chat = (turn ? auditBlockField(turn.block, "Session") : null) ?? readMessage(projectDir, id)?.session ?? null;
  return chat === null ? null : personsGateReply(projectDir, chat, STAGE).words;
}

function targetState(
  projectDir: string,
  unit: string | null,
  intentId: string,
  record: PlanApprovalAskRecord | null,
  issued: CodeGenerationIssuance,
  planApprovalOff = false,
  use: CodeGenerationApprovalUse = "build",
  contract: ContractBlockUse = "as-is",
): TargetState {
  const approval = evaluateCodeGenerationApproval(projectDir, { unit }, issued, use);
  const reviewRequested = codeGenerationPlanReviewRequested(projectDir, unit, intentId);
  if (!reviewRequested && codeGenerationExecutionAllowed(projectDir, { unit }, approval, issued)) {
    return { unit, kind: "approved" };
  }
  const result = record?.results?.find((entry) => entry.unit === unit);
  // A plan sent back waits for its change before its Testing Contract is
  // written: a fresh block would make it read as revised.
  if (result?.choice === "request-changes" && result.fingerprint === approval.approvalFingerprint) {
    return {
      unit,
      kind: "revise",
      ...(result.feedback ? { feedback: result.feedback } : {}),
    };
  }
  const revision = rejectionRevision(projectDir, unit, intentId);
  if (revision !== null) return { unit, kind: "revise", ...revision };
  // A plan with an approval on record is no question coming: a reader counts it as it stands.
  const readiness = codeGenerationPlanReadiness(
    projectDir, unit, contract === "count" && approval.approved ? "as-is" : contract,
    result?.choice === "repair" && result.edited === true,
  );
  // The plan's Testing Contract was written: the target is read again as it now
  // stands, so a plan sent back reads as sent back, an approved one as approved.
  if (readiness.ready && readiness.written) {
    return targetState(projectDir, unit, intentId, record, issued, planApprovalOff, use);
  }
  if (result?.choice === "repair" && !readiness.ready) {
    return { unit, kind: "repair", ...(result.note ? { note: result.note } : {}) };
  }
  if (!readiness.ready) {
    return { unit, kind: "plan", ...(readiness.note ? { note: readiness.note } : {}) };
  }
  // Plan approval is off: build the plan as written, unless the person asked to
  // review it first. That request is for this plan only; later Units still build.
  if (planApprovalOff && !reviewRequested) return { unit, kind: "skip" };
  return {
    unit, kind: "ask", repaired: result?.choice === "repair" && result.edited === true,
    // An approval stands, and only the files it is held against cannot be read now.
    approvedBefore: approval.executionFailure !== undefined,
  };
}

/**
 * True while the engine's Plan Approval question is open for this Unit: asked,
 * and not yet answered for it. Read from the question's own record, so it
 * holds with or without a chat session's directive marker.
 */
export function planApprovalQuestionOpenFor(projectDir: string, unit: string): boolean {
  const record = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
  if (record === null) return false;
  if (!record.targets.some((target) => target.unit === unit)) return false;
  return !(record.results ?? []).some((result) => result.unit === unit);
}

// In place: the engine keys a run-stage's rule route and a swarm's publication
// context by the directive object itself.
function withPlanState<T extends RunStageDirective | InvokeSwarmDirective>(
  directive: T,
  state: CodeGenerationPlanApprovalState,
): T {
  directive.plan_approval = state;
  return directive;
}

/**
 * The refusals `next` hands out that offer building the plan anyway: `next`
 * keeps when the first was shown (notePlanApprovalOverrideOffered), outside a
 * read-only probe.
 */
export const planApprovalOverrideOffers = new WeakSet<Directive>();

/**
 * The directive `next` emits in place of a code-generation run-stage or
 * invoke-swarm: the same directive marked plan or build, or the engine's Plan
 * Approval question. Nothing is written until `publishPlanApprovalAsk`, but a
 * plan's Testing Contract block (codeGenerationPlanReadiness), outside the Stop
 * hook's read-only probe.
 * An isolated run's plan step and question carry that run's own `next`
 * (stepNextCommand) for the step to name, since a bare `next` routes the main
 * workflow; the workflow's carry none.
 */
export function routeCodeGenerationPlanApproval(projectDir: string, directive: Directive): Directive {
  const routed = routedPlanApproval(projectDir, directive);
  if (directive.kind !== "run-stage" || directive.single !== true) return routed;
  if (routed.kind === "run-stage" && ["plan", "revise", "repair"].includes(routed.plan_approval?.status ?? "")) {
    (routed.plan_approval as CodeGenerationPlanApprovalState).next = stepNextCommand(projectDir, directive);
  } else if (routed.kind === "ask" && routed.ask_type === PLAN_APPROVAL_ASK_TYPE) {
    (routed as PlanApprovalAskDirective).plan_approval.next = stepNextCommand(projectDir, directive);
  }
  return routed;
}

function routedPlanApproval(projectDir: string, directive: Directive): Directive {
  if (!isPlanApprovalBeat(directive)) return directive;
  const units: Array<string | null> = directive.kind === "run-stage"
    ? [directive.unit ?? null]
    : directive.units;
  if (units.length === 0) return directive;
  const intentId = intentIdFor(projectDir);
  const record = readPlanApprovalAsk(projectDir, intentId);
  // The person is editing the files: show the same question, in edit mode,
  // until they say done, and once they reply, how to record it. Nothing is
  // recomputed from half-edited files.
  if (
    record?.mode === "editing" &&
    record.results === undefined &&
    record.targets.length === units.length &&
    record.targets.every((target) => units.includes(target.unit))
  ) {
    const replied = planApprovalEditingReplyStep(projectDir);
    // An isolated run's reply goes on with that run's own `next`.
    const then = directive.kind === "run-stage" && directive.single === true
      ? `Then run \`${stepNextCommand(projectDir, directive)}\`.`
      : "Then run next.";
    return planApprovalAskDirective(projectDir, record.targets.map((target) => target.unit), {
      question: record.question,
      editing: true,
      note: record.lastNotice ?? (replied
        ? `The person replied while editing the files: ${replied}. ${then}`
        : "The person is editing the files. Wait for them to say done; do not change those files yourself."),
    });
  }
  const setting = planApprovalSettingFor(projectDir);
  const planApprovalOff = setting?.value === "off";
  // The plans asked about are the ones this directive builds, whatever the
  // engine said last (the question, a pause, or a directive a compacted chat
  // must re-read).
  // A Unit that owes only its completion receipt was built and reviewed: its
  // plan is read as the completion reads it. A build directive keeps the build
  // reading the guard and the brief use, so the plan `next` calls approved is
  // one they admit (a reviewed stage-level build whose contract moved after its
  // review gets its finish step instead, unless the person asked to see the
  // plan again: finishedReviewStep, codeGenerationBuildFinishes).
  const use: CodeGenerationApprovalUse =
    directive.kind === "run-stage" && directive.unit_record_step !== undefined ? "completion" : "build";
  const contract: ContractBlockUse = isReadOnlyEngineProbe() ? "as-is" : "write";
  const states = units.map((unit) => targetState(projectDir, unit, intentId, record, directive, planApprovalOff, use, contract));
  if (states.every((state) => state.kind === "approved")) {
    // Under a lowered Guard Policy an approved plan that changed still builds;
    // the person hears what changed and is asked whether to go back to it, or,
    // once the build has started, whether to build it instead.
    const approved = withPlanState(directive, { status: "approved" });
    const changed = units.flatMap((unit) => approvedPlanChangeLine(projectDir, { unit }, directive) ?? []);
    if (changed.length > 0) approved.change_notices = [...(approved.change_notices ?? []), ...changed];
    return approved;
  }
  const working = states.filter((state): state is Extract<TargetState, { kind: "plan" | "revise" | "repair" }> =>
    state.kind === "plan" || state.kind === "revise" || state.kind === "repair");
  if (working.length > 0) {
    if (directive.kind === "run-stage") {
      const only = working[0];
      return withPlanState(directive, {
        status: only.kind,
        ...(only.note ? { note: only.note } : {}),
        ...(only.feedback ? { feedback: only.feedback } : {}),
      });
    }
    return withPlanState(directive, {
      status: "plan",
      units: working.map((state): CodeGenerationPlanUnitState => ({
        unit: state.unit as string,
        status: state.kind,
        ...(state.note ? { note: state.note } : {}),
        ...(state.feedback ? { feedback: state.feedback } : {}),
      })),
    });
  }
  const asking = states.filter((state): state is Extract<TargetState, { kind: "ask" }> => state.kind === "ask");
  // Approval needs a workspace source that can be read, or generation could
  // never start from it. Say so before asking, never after. With the
  // plan-approval check standing aside the build starts without that record,
  // so the question is asked (and plan approval off builds) as usual.
  if (
    workspaceSourceState(projectDir) === null &&
    !units.every((unit) => codeGenerationBuildsWithoutSource(projectDir, { unit }, asking.length === 0))
  ) {
    const when = asking.length > 0 && asking.every((state) => state.approvedBefore) ? "approved" : "ask";
    const ahead = (): string | null => restartAheadLine(projectDir, directive.kind === "invoke-swarm");
    const stopped = new PlanApprovalUnbindableError(projectDir, { when, units, ahead });
    const refusal: Directive = { kind: "error", message: stopped.message, ...(stopped.onYes === undefined ? {} : { offer_note: stopped.onYes }) };
    if (stopped.offersBuildAnyway) planApprovalOverrideOffers.add(refusal);
    return refusal;
  }
  if (asking.length === 0 && setting !== null) {
    const skipped = states.filter((state) => state.kind === "skip").map((state) => state.unit);
    return withPlanState(directive, {
      status: "approved",
      skipped: true,
      notice: planApprovalOffNotice(projectDir, skipped, setting),
    });
  }
  const askUnits = asking.map((state) => state.unit);
  const repaired = asking.some((state) => state.repaired);
  const question = planQuestion(askUnits, repaired);
  const reShown = record !== null && record.results === undefined && record.question === question &&
    record.targets.length === askUnits.length && record.targets.every((target) => askUnits.includes(target.unit));
  // Under strict a changed approved plan is asked about again; the question
  // says first what changed since the person approved it, and that they can
  // go back to it.
  const changed = askUnits.flatMap((unit) => approvedPlanChangeLine(projectDir, { unit }, directive, true) ?? []);
  return planApprovalAskDirective(projectDir, askUnits, {
    question,
    editing: false,
    ...(changed.length > 0
      ? { note: changed.join(" ") }
      : reShown && record?.lastNotice ? { note: record.lastNotice } : {}),
  });
}

function planApprovalAskDirective(
  projectDir: string,
  units: Array<string | null>,
  options: { question: string; editing: boolean; note?: string },
): PlanApprovalAskDirective {
  const grouped = units.length > 1;
  const changed = changedBeforeApprovalLine(projectDir);
  // A request to turn plan approval off refused before this plan was shown is
  // answered in its question (planApprovalOffLine), on Claude Code in the box
  // the engine fills (boxAdditions). Edit mode's note is the agent's.
  const line = !options.editing && runtimeHarnessName(projectDir) !== "claude"
    ? planApprovalOffLine(projectDir, readPlanApprovalAsk(projectDir, intentIdFor(projectDir))?.issuedAt)
    : null;
  const note = [options.note, line ?? ""].filter(Boolean).join("\n\n");
  return {
    kind: "ask",
    ask_type: "plan-approval",
    response_route: "next",
    stage: STAGE,
    question: options.question,
    ...(units.length === 1 && units[0] !== null ? { unit: units[0] } : {}),
    plan_approval: {
      targets: units.map((unit) => targetView(projectDir, unit, underSummary(projectDir, [unit], changed))),
      choices: [...(grouped ? GROUPED_PLAN_APPROVAL_CHOICES : PLAN_APPROVAL_CHOICES)],
      editing: options.editing,
      ...(note ? { note } : {}),
    },
  };
}

// --- Publishing the question ---------------------------------------------------

/**
 * The id the code plan question goes out with. The question is its slot: while
 * it is unanswered it keeps its id, its plans edited or not (what it shows is
 * recorded beside it). A record answered, or reopened for a fresh look, asks a
 * new question; in a clone, which keeps no record of its own, the committed
 * record's open one is the question.
 */
export function planApprovalQuestionId(projectDir: string, _directive: PlanApprovalAskDirective): string | null {
  try {
    const existing = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
    if (existing !== null) {
      return existing.results === undefined && existing.questionId ? existing.questionId : newQuestionId(projectDir);
    }
    return openSlotQuestionId(projectDir, { type: PLAN_APPROVAL_ASK_TYPE, stage: STAGE }) ?? newQuestionId(projectDir);
  } catch {
    return null;
  }
}

// The fingerprint of a target's plan and test instructions as they stand, null
// when the plan holds no readable Testing Contract.
function planAsItStands(
  projectDir: string,
  unit: string | null,
  authority: ReturnType<typeof resolveCodeGenerationAuthority>,
): string | null {
  const dir = codeGenerationRecordDir(projectDir, unit);
  const plan = readText(join(dir, PLAN_FILE));
  const read = readTestingContract(plan);
  return "contract" in read
    ? approvalFingerprint(plan, readText(join(dir, INSTRUCTIONS_FILE)), read.contract.contract_sha256, authority)
    : null;
}

// The plan question goes on the record: QUESTION_ASKED the first time its id is
// handed out, QUESTION_SHOWN in a chat that had not seen it or with its plans
// changed. Record-only.
function recordPlanQuestion(
  projectDir: string,
  directive: PlanApprovalAskDirective,
  record: PlanApprovalAskRecord,
  session: string | null,
): void {
  const id = record.questionId;
  if (!id) return;
  try {
    const shows = questionShows(record.targets.map((target) => `${target.unit ?? ""}:${target.fingerprint}`));
    if (recordedQuestion(projectDir, id) === null) {
      const units = record.targets.map((target) => target.unit).filter((unit): unit is string => unit !== null);
      appendAuditEntryUnlocked("QUESTION_ASKED", {
        ...askedQuestionFields(projectDir, { type: PLAN_APPROVAL_ASK_TYPE, shows, chat: session, id }),
        Stage: STAGE,
        ...(units.length === 1 ? { Unit: units[0] } : units.length > 1 ? { Units: units.join(", ") } : {}),
        "Ask Id": record.askId,
        Options: JSON.stringify(record.choices),
        [QUESTION_TEXT_FIELD]: questionTextSha(record.question),
        ...(directive.plan_approval.targets[0]?.questions_path
          ? { "Questions File": directive.plan_approval.targets[0].questions_path }
          : {}),
      }, projectDir);
      return;
    }
    const shown = shownAgainFields(projectDir, id, session, shows);
    if (shown !== null) appendAuditEntryUnlocked("QUESTION_SHOWN", { ...shown, "Ask Id": record.askId }, projectDir);
  } catch {
    // The question is asked either way; its record is bookkeeping.
  }
}

/**
 * Called after the ask marker is published: record the question in the
 * protected store and write each target's questions file. The same unanswered
 * question for the same files keeps its id, so a restart or a new chat shows
 * the question the person was already asked.
 */
export function publishPlanApprovalAsk(
  projectDir: string,
  directive: PlanApprovalAskDirective,
  session?: string,
): void {
  withAuditLock(projectDir, () => {
    const units = directive.plan_approval.targets.map((target) => target.unit);
    const authorities = units.map((unit) => resolveCodeGenerationAuthority(projectDir, { unit }));
    const intentId = authorities[0].intentId;
    // A review asked for while no plan was named is for these plans now, each
    // until its own answer.
    const pendingReview = nextPlanReviewId(intentId);
    if (planApprovalReviewRequested(projectDir, pendingReview, intentId)) {
      requestPlanApprovalReviews(projectDir, authorities.map((authority) => authority.targetId), intentId);
      clearPlanApprovalReviewRequest(projectDir, pendingReview, intentId);
    }
    const existing = readPlanApprovalAsk(projectDir, intentId);
    if (directive.plan_approval.editing && existing?.mode === "editing") {
      writePlanApprovalAsk(projectDir, { ...existing, bound: true, ...shownNow(existing, session) });
      return;
    }
    const source = workspaceSourceState(projectDir);
    const targets = units.map((unit, index) => {
      const authority = authorities[index];
      const fingerprint = planAsItStands(projectDir, unit, authority);
      if (fingerprint === null) {
        throw new Error(`Plan Approval for ${targetLabel(unit)} needs a valid Testing Contract before it is asked.`);
      }
      return { unit, targetId: authority.targetId, fingerprint };
    });
    const same = existing !== null && existing.results === undefined && existing.mode === "ask" &&
      existing.question === directive.question && existing.targets.length === targets.length &&
      existing.targets.every((target) =>
        targets.some((current) => current.unit === target.unit && current.fingerprint === target.fingerprint));
    const questionId = (same ? existing?.questionId : undefined) ?? directive.question_id ?? newQuestionId(projectDir);
    const record: PlanApprovalAskRecord = same && existing
      ? { ...existing, bound: true, ...shownNow(existing, session), questionId }
      : {
          version: 1,
          askId: randomBytes(16).toString("hex"),
          intentId,
          targets,
          question: directive.question,
          choices: directive.plan_approval.choices,
          mode: "ask",
          bound: true,
          ...shownNow(null, session),
          ...shownFromNow(projectDir),
          questionId,
        };
    writePlanApprovalAsk(projectDir, record);
    recordPlanQuestion(projectDir, directive, record, session ?? null);
    directive.plan_approval.targets.forEach((view, index) => {
      const path = join(projectDir, view.questions_path);
      const fileWith = (summary: string[]) => questionsFileContent(
        directive.question,
        { ...view, summary },
        directive.plan_approval.choices,
        targets[index].fingerprint,
        source?.fingerprint ?? "unbindable",
        "",
      );
      const content = fileWith(view.summary);
      const onDisk = readText(path);
      if (onDisk === content) return;
      // The file invites the person to answer on its `[Answer]:` line. While
      // the same question stands, the engine never erases what they wrote: a
      // file where only their answer differs stays as it is, and a file
      // written again for another line carries their answer (below). A new
      // question is written fresh.
      if (same && onlyTheirAnswerDiffers(onDisk, content)) return;
      // Nor is it rewritten for the repos line alone: a file an earlier AI-DLC
      // wrote without it (a teammate's clone included) is kept wherever the file
      // without the line would be, and the line comes with a rewrite for another reason.
      const named = underSummary(projectDir, [view.unit], null);
      const without = named.length === 0 ? null : fileWith(view.summary.filter((line) => !named.includes(line)));
      if (without !== null && (onDisk === without || (same && onlyTheirAnswerDiffers(onDisk, without)))) return;
      // Their answer is the `[Answer]:` line and whatever they wrote under it:
      // the template ends with that line. It is carried whole, and only out of
      // the file about this plan; the engine's record of a plan built without
      // asking holds no answer of theirs.
      const at = onDisk.search(/^\[Answer\]:/m);
      const theirs = at < 0 ? "" : onDisk.slice(at).replace(/\r\n/g, "\n");
      const written = theirs.slice("[Answer]:".length).trim();
      const carry = same && written !== "" && !onDisk.slice(0, at).includes(BUILT_WITHOUT_ASKING_INTRO[0]) &&
        recordedApprovalFingerprint(onDisk) === targets[index].fingerprint;
      const file = carry ? `${content.slice(0, content.lastIndexOf("[Answer]:"))}${theirs}` : content;
      // The same bytes are not written again: an editor holding the file open would ask about a change on disk.
      if (file !== onDisk) writeFileAtomic(path, file);
    });
  });
}

// --- Plan approval off ------------------------------------------------------------
//
// With plan approval off the plan is built as written. The person hears one
// line naming it, and the engine keeps the same record an approval would leave
// (questions file, receipt, audit row), each marked as not asked, so generation
// start, the worker brief, the swarm, and team merge read it unchanged.

export const PLAN_APPROVAL_OFF_ANSWER = "Plan approval off";

function planApprovalSettingFor(projectDir: string): PlanApprovalSetting | null {
  try {
    return resolvePlanApprovalSetting(projectDir, readFileSync(stateFilePath(projectDir), "utf-8"));
  } catch {
    return null;
  }
}

// The receipt reader judges a plan built without asking by this setting too.
readPlanApprovalSettingWith((projectDir) => planApprovalSettingFor(projectDir)?.value === "off");

/**
 * A Kiro IDE window that passes hooks no message text keeps its picker, so no
 * plan is built without asking there. With plan approval off, one line says so
 * and what an update enables; null while it is on.
 */
export function legacyPlanApprovalOffNotice(
  projectDir: string,
  directive: RunStageDirective | InvokeSwarmDirective,
): string | null {
  const setting = planApprovalSettingFor(projectDir);
  if (setting?.value !== "off") return null;
  const units: Array<string | null> = directive.kind === "run-stage" ? [directive.unit ?? null] : directive.units;
  const asking = units.some((unit) =>
    !codeGenerationExecutionAllowed(projectDir, { unit }, evaluateCodeGenerationApproval(projectDir, { unit }))
  );
  if (!asking) return null;
  return `Plan approval is off for this piece of work (${changeControlSourceLabel(setting.source)}), ` +
    "but this Kiro IDE build does not pass your messages to AI-DLC, so each plan is still shown here " +
    "for you to approve. Updating Kiro IDE lets plans build without asking.";
}

// The build starts as this line is said, so it asks nothing: a question here
// could not change a build already running. Going over the plan stays the
// person's to ask for, in their own words.
function planApprovalOffNotice(projectDir: string, units: Array<string | null>, setting: PlanApprovalSetting): string {
  const paths = units.map((unit) => targetView(projectDir, unit).plan_path);
  const written = paths.length === 1 ? `Plan written: ${paths[0]}.` : `Plans written: ${paths.join(", ")}.`;
  return `${written} Plan approval (${CHECK_GLOSS["plan-approval"]}) is off for this piece of work ` +
    `(${changeControlSourceLabel(setting.source)}). Starting code generation now. ` +
    `You can ask me to go over the ${paths.length === 1 ? "plan" : "plans"} at any time.`;
}

/**
 * Called after a build directive routed with plan approval off is published:
 * record, for each target that has no approval yet, that its plan was built
 * without asking. Idempotent for the same files. True when every target may
 * now build; false when nothing could be recorded for one (plan approval was
 * turned back on, or its plan or the workspace could not be read).
 */
export function publishPlanApprovalSkip(
  projectDir: string,
  directive: RunStageDirective | InvokeSwarmDirective,
): boolean {
  const units: Array<string | null> = directive.kind === "run-stage" ? [directive.unit ?? null] : directive.units;
  const setting = planApprovalSettingFor(projectDir);
  return withAuditLock(projectDir, () => {
    for (const unit of units) {
      if (setting?.value !== "off" || codeGenerationExecutionAllowed(projectDir, { unit })) continue;
      recordPlanApprovalSkipped(projectDir, unit, setting);
    }
    return units.every((unit) => codeGenerationExecutionAllowed(projectDir, { unit }));
  });
}

function recordPlanApprovalSkipped(projectDir: string, unit: string | null, setting: PlanApprovalSetting): void {
  const dir = codeGenerationRecordDir(projectDir, unit);
  const plan = readText(join(dir, PLAN_FILE));
  const instructions = readText(join(dir, INSTRUCTIONS_FILE));
  const read = readTestingContract(plan);
  if (!("contract" in read) || !instructions.trim()) return;
  // Plan approval off asks nothing; a project whose files cannot all be read
  // builds without a record of where it started.
  const source = workspaceSourceState(projectDir);
  const sourceFingerprint = source?.fingerprint ?? UNBINDABLE_FINGERPRINT;
  const authority = resolveCodeGenerationAuthority(projectDir, { unit });
  const fingerprint = approvalFingerprint(plan, instructions, read.contract.contract_sha256, authority);
  const view = targetView(projectDir, unit);
  const reason = `plan approval is off for this piece of work (${changeControlSourceLabel(setting.source)})`;
  const questionsPath = join(dir, QUESTIONS_FILE);
  const questions = questionsFileContent(
    `Built without asking: ${reason}.`,
    view, [], fingerprint, sourceFingerprint, PLAN_APPROVAL_OFF_ANSWER, BUILT_WITHOUT_ASKING_INTRO,
  );
  const questionsFile = toPosix(relative(projectDir, questionsPath));
  const receipt: PlanApprovalRuntimeReceipt = {
    version: 1,
    targetId: authority.targetId,
    intentId: authority.intentId,
    runFloor: authority.runFloor,
    fingerprint,
    questionsFile,
    promptSha256: planApprovalPromptSha256(questions),
    directiveEpoch: authority.directiveEpoch,
    sourceFloor: authority.sourceFloor,
    markerRevision: authority.markerRevision,
    plannedSourceSha256: sourceFingerprint,
    session: "engine",
    challengeId: "plan-approval-off",
    choice: "Approve Plan",
    questionsSha256: createHash("sha256").update(questions, "utf-8").digest("hex"),
    certifiedSourceSha256: sourceFingerprint,
    status: "approved",
    skipped: { source: setting.source },
  };
  withActiveDirectiveLock(projectDir, () => {
    writeFileAtomic(questionsPath, questions);
    writePlanApprovalReceipt(projectDir, receipt);
    if (source !== null) writeWorkspaceSourceSnapshot(projectDir, STAGE, source);
  });
  appendAuditEntryUnlocked("PLAN_APPROVAL_SKIPPED", {
    Stage: STAGE,
    Details: PLAN_APPROVAL_OFF_ANSWER,
    Checkpoint: "plan-approval",
    "Plan Target": authority.targetId,
    Intent: authority.intentId,
    "Directive Epoch": authority.directiveEpoch,
    "Run floor": authority.runFloor,
    "Approval Fingerprint": fingerprint,
    "Questions File": questionsFile,
    "Questions SHA-256": receipt.questionsSha256,
    "Prompt SHA-256": receipt.promptSha256,
    Source: setting.source,
    ...(unit !== null ? { Unit: unit, ...claimAttemptFields(projectDir, unit) } : {}),
  }, projectDir);
  collectStalePlanApprovalReceipts(projectDir, authority.intentId, authority.targetId, authority.runFloor);
}

// --- Recording an answer -------------------------------------------------------

// The engine's open Plan Approval question. `answered`: also while some (or,
// with "all", every) target already has an answer, for keeping replies to a
// grouped question and for the agent's record of a choice already recorded.
// `underTheirPark`: also the question a park the person asked for stands
// over, when no other step is on record: the park's fields bind the step to
// the state, and lifting them (as the unpark does) makes it the open step
// again, so what they type meanwhile is their reply to it (`parked` then).
function currentPlanApprovalAsk(
  projectDir: string,
  answered: "none" | "some" | "all" = "none",
  underTheirPark = false,
): { marker: ActiveDirectiveMarker; record: PlanApprovalAskRecord; parked: boolean } | null {
  const state = runStateContent(projectDir);
  if (state === null) return null;
  const standing = readActiveDirectiveMarker(projectDir, state);
  const parked = standing === null && underTheirPark && parkedByThePerson(state);
  const marker = parked ? readActiveDirectiveMarker(projectDir, parkLifted(state)) : standing;
  if (marker?.version !== 2 || marker.kind !== "ask" || marker.ask_type !== PLAN_APPROVAL_ASK_TYPE) return null;
  const record = readPlanApprovalAsk(projectDir, marker.intent_uuid ?? "bare-space");
  if (record === null) return null;
  if (record.results !== undefined) {
    const all = record.targets.every((target) => record.results?.some((result) => result.unit === target.unit));
    if (answered === "none" || (all && answered !== "all")) return null;
  }
  const markerUnits: Array<string | null> = marker.unit !== undefined
    ? [marker.unit]
    : marker.units?.length ? marker.units : [null];
  const same = record.targets.length === markerUnits.length &&
    record.targets.every((target) => markerUnits.includes(target.unit));
  return same ? { marker, record, parked } : null;
}

// A question shown fresh: its answer and what was said since both start here.
function shownFromNow(projectDir: string): { repliesFrom: AuditMark; shownFrom: AuditMark } {
  const mark = auditMark(projectDir);
  return { repliesFrom: mark, shownFrom: mark };
}

// Whether the person replied after the mark their answer is read from. A
// question shown before marks kept a time, whose answer is still read from its
// showing, lends it the time it was last shown, never earlier than the first,
// for a shard a claim put back short of the mark (replyTurnsAfter). Still the
// showing's: repliesFrom is shownFrom, or, on a record from before shownFrom,
// it is asking with nothing answered, since only the person's edit of the
// files moved it and that ends with an answer. Moved, it lends none. A record
// reopened for a fresh look on the old release and not shown since keeps its
// old time; its replies were cleared, so it is asked again before this counts.
function repliedSinceShown(projectDir: string, record: PlanApprovalAskRecord, mark: AuditMark): boolean {
  const shown = record.shownFrom;
  const unmoved = mark.at === undefined && (shown !== undefined
    ? shown.shard === mark.shard && shown.offset === mark.offset
    : record.mode === "ask" && !record.results?.length);
  return personRepliedAfter(projectDir, mark, unmoved ? record.issuedAt : undefined);
}

/**
 * Where the record stood when the Plan Approval question was shown, while it is
 * the open step with a plan still unanswered; "due" while the step on record
 * builds a written plan that `next` would ask about now, its question not shown
 * yet; else null. A record from before shownFrom reads the mark its answer
 * reads (repliesFrom, personRepliedAfter).
 */
export function planQuestionShown(projectDir: string): AuditMark | "due" | null {
  const record = currentPlanApprovalAsk(projectDir, "some")?.record;
  if (record !== undefined) return record.shownFrom ?? record.repliesFrom ?? null;
  return planQuestionDue(projectDir) ? "due" : null;
}

// The plan step is on record and a plan it builds is ready for the person's
// approval, read the way `next` routes it (targetState).
function planQuestionDue(projectDir: string): boolean {
  try {
    const marker = readActiveDirectiveMarker(projectDir, readFileSync(stateFilePath(projectDir), "utf-8"));
    if (marker?.version !== 2 || marker.kind === "ask") return false;
    const issued = codeGenerationIssuance(marker);
    if (issued === null) return false;
    const intentId = marker.intent_uuid ?? "bare-space";
    const record = readPlanApprovalAsk(projectDir, intentId);
    const units = issued.kind === "invoke-swarm" ? issued.units : [issued.unit?.trim() || null];
    const off = planApprovalSettingFor(projectDir)?.value === "off";
    return units.some((unit) => targetState(projectDir, unit, intentId, record, issued, off, "build", "count").kind === "ask");
  } catch {
    return false;
  }
}

/**
 * The engine's Plan Approval question while it is the open step: whether every
 * plan it asks about has an answer, the choice on record when every plan has
 * the same one, whether the person is editing the files, its question id
 * (null on a record from before ids), and the choices it offers, in the order
 * shown. It reads none of the person's words: the conductor reads their reply
 * and records the choice. Null when it is not the open step.
 */
export function openPlanApprovalQuestion(
  projectDir: string,
): {
  answered: boolean; editing: boolean; recorded: PlanApprovalAnswerChoice | null; questionId: string | null;
  choices: readonly string[];
} | null {
  try {
    const open = currentPlanApprovalAsk(projectDir, "all");
    if (open === null) return null;
    const { record } = open;
    const answered = record.targets.every((target) => record.results?.some((result) => result.unit === target.unit));
    const choices = new Set((record.results ?? []).map((result) => result.choice));
    const only = choices.size === 1 ? [...choices][0] : null;
    return {
      answered,
      editing: record.mode === "editing",
      recorded: record.mode === "editing" ? "edit" : answered && only !== null && only !== "repair" ? only : null,
      questionId: record.questionId ?? null,
      choices: record.choices,
    };
  } catch {
    return null;
  }
}

type TargetApproval =
  | { ok: true; result: PlanApprovalAskResult; changed: boolean; notice?: string }
  // `unseen`: not the plan their answer was about, so nothing is recorded and `next` asks about it (unseenPlanStep).
  | { ok: false; result?: PlanApprovalAskResult; unseen?: true; notice: string };

// The step behind an answer that left a changed plan out, said once and last: a
// choice they made for another plan of the question is recorded before `next`,
// which asks anew about every plan with no answer on record. It promises no
// question: a setting in the same reply can make `next` build without one.
function unseenPlanStep(waiting: Array<string | null> = []): string {
  return waiting.length === 0
    ? "Run next and follow the step it returns."
    : `Record the person's choice for ${labels(waiting)} too, then run next and follow the step it returns.`;
}

// Approve one target with its files exactly as they are now. Caller holds the
// audit lock; the receipt is written under the active-directive lock too, the
// order the old answer command used.
function approveTarget(
  projectDir: string,
  record: PlanApprovalAskRecord,
  unit: string | null,
  session: string,
  words?: string,
  // The message record of the latest reply the words hold.
  messageId?: string,
): TargetApproval {
  const dir = codeGenerationRecordDir(projectDir, unit);
  const planPath = join(dir, PLAN_FILE);
  const planAsFound = readText(planPath);
  let plan = planAsFound;
  const instructions = readText(join(dir, INSTRUCTIONS_FILE));
  const view = targetView(projectDir, unit, underSummary(projectDir, [unit], changedBeforeApprovalLine(projectDir)));
  // Only the person's own editing turn makes a repair theirs. Anything else is
  // the engine's or the agent's own doing, and a question that calls it their
  // edit describes work they never did.
  const theirEdit = record.mode === "editing";
  const repair = (note: string): TargetApproval => ({
    ok: false,
    result: { unit, choice: "repair", fingerprint: "", note, ...(theirEdit ? { edited: true as const } : {}) },
    notice: `AIDLC Plan Approval: ${note} Nothing was approved for ${targetLabel(unit)}. Run next: repair it, and ` +
      (theirEdit
        ? "the engine will ask the person once to build the edited plan."
        : "the engine will ask the person to approve the plan once it is sound."),
  });
  // The plan or its test instructions are the agent's own output. Missing or
  // empty, there is nothing to repair and nothing of theirs to ask about: the
  // next `next` routes the planning step that writes it (plan readiness names
  // the file), and the person is asked once afterwards.
  //
  // Their own editing turn has to end even so. The record goes back to "ask"
  // only when an answer records a result, and while it still says "editing" the
  // question comes back as the edit-mode one and the guard keeps those files to
  // them: nobody could write the file, the person would be asked to say done
  // again, and a "stop for today" on the same answer would be lost with the
  // refusal. So their turn ends with a repair result, carrying no `edited` flag
  // because an empty file is not the edit they made.
  const missing = (note: string): TargetApproval => {
    const notice = `AIDLC Plan Approval: ${note} Nothing was approved for ${targetLabel(unit)}. ` +
      (theirEdit
        ? "Run next: write it, and the engine will ask the person to approve the plan."
        : "Run next and follow the step it names: the plan is written first, then the person is asked once.");
    return theirEdit
      ? { ok: false, result: { unit, choice: "repair", fingerprint: "", note }, notice }
      : { ok: false, notice };
  };
  if (!plan.trim()) return missing(`${view.plan_path} is empty.`);
  if (!instructions.trim()) return missing(`${view.instructions_path} is empty.`);
  const read = readTestingContract(plan);
  if (!("contract" in read)) {
    return repair(theirEdit
      ? `the edit broke the Testing Contract block in ${view.plan_path} (${read.defect}).`
      : `the Testing Contract block in ${view.plan_path} is not valid (${read.defect}).`);
  }
  // The block the engine rendered is out of date because a scope or setting the
  // person changed moved the posture under it (a block they edited themselves
  // fails its own hash and took the branch above). It is engine output, so the
  // engine renders it again and their approval counts for the plan with the
  // fresh block: nothing is put back to them for a staleness they did not cause.
  const posture = resolveTestingPosture(projectDir);
  let contractHash = read.contract.contract_sha256;
  let rendered: string | null = null;
  if (!testingContractCurrent(projectDir, read.contract, posture)) {
    const refreshed = usableTestingContract(posture) ? replaceTestingContractSection(plan, posture, theirEdit) : null;
    if (refreshed === null) {
      return repair(`the Testing Contract in ${view.plan_path} is out of date and needs to be rendered again.`);
    }
    plan = refreshed;
    contractHash = posture.contract_sha256;
    rendered = "AIDLC Plan Approval: the plan's Testing Contract (the test rules your build follows) was rendered " +
      "again because the scope or settings changed; the plan's steps are unchanged. Tell them in one line.";
  }
  if (!usableTestingContract(rendered === null ? read.contract : posture)) {
    return repair(`the Testing Contract in ${view.plan_path} has missing or inconsistent executable fields.`);
  }
  const source = workspaceSourceState(projectDir);
  if (source === null && !codeGenerationBuildsWithoutSource(projectDir, { unit })) {
    return {
      ok: false,
      notice: `AIDLC Plan Approval: nothing was recorded because the workspace source cannot be read right now` +
        `${workspaceSourceFailureSuffix()}. Run next for the repair.`,
    };
  }
  const sourceFingerprint = source?.fingerprint ?? UNBINDABLE_FINGERPRINT;
  const authority = resolveCodeGenerationAuthority(projectDir, { unit });
  const fingerprint = approvalFingerprint(plan, instructions, contractHash, authority);
  // What the person's own content came to when the question was answered: a
  // re-rendered contract block moves the fingerprint on its own, and that is
  // not the plan changing since they read it.
  const theirContent = rendered === null
    ? fingerprint
    : approvalFingerprint(planAsFound, instructions, read.contract.contract_sha256, authority);
  const asked = record.targets.find((target) => target.unit === unit)?.fingerprint;
  const changed = asked !== undefined && asked !== theirContent;
  // Their answer is about the plan as it stood when they wrote. "Yes, fix them"
  // is no approval of the plan the fix left; `next` shows that one and asks. A
  // reply that does not say how it stood counts for the plan they were shown
  // and for no other, their own edit included: nobody can tell who changed it
  // last, so it is asked about once.
  const replied = record.replies?.at(-1)?.plans?.[authority.targetId];
  if (replied !== undefined ? replied !== theirContent : changed) {
    return {
      ok: false,
      unseen: true,
      notice: "AIDLC Plan Approval: the plan or its test instructions changed " +
        `${replied !== undefined ? "after the person's last reply" : "since the question was shown"}. ` +
        `Nothing was approved for ${targetLabel(unit)}.`,
    };
  }
  const questionsPath = join(dir, QUESTIONS_FILE);
  const theirLine = answerLineAsFound(
    readText(questionsPath), record.results?.find((result) => result.unit === unit)?.choice, record.mode === "editing",
  );
  const questions = questionsFileContent(
    record.question, view, record.choices, fingerprint, sourceFingerprint, APPROVED_ANSWER,
  );
  const questionsFile = toPosix(relative(projectDir, questionsPath));
  const receipt: PlanApprovalRuntimeReceipt = {
    version: 1,
    targetId: authority.targetId,
    intentId: authority.intentId,
    runFloor: authority.runFloor,
    fingerprint,
    questionsFile,
    promptSha256: planApprovalPromptSha256(questions),
    directiveEpoch: authority.directiveEpoch,
    sourceFloor: authority.sourceFloor,
    markerRevision: authority.markerRevision,
    plannedSourceSha256: sourceFingerprint,
    session,
    challengeId: record.askId,
    choice: "Approve Plan",
    questionsSha256: createHash("sha256").update(questions, "utf-8").digest("hex"),
    certifiedSourceSha256: sourceFingerprint,
    status: "approved",
  };
  withActiveDirectiveLock(projectDir, () => {
    // The re-rendered plan is written first: the receipt, the copy kept for the
    // way back, and the fingerprint all describe the plan as it now stands.
    if (rendered !== null) writeFileAtomic(planPath, plan);
    writeFileAtomic(questionsPath, questions);
    writePlanApprovalReceipt(projectDir, receipt);
    // Their approval ends any earlier offer to build it anyway.
    clearPlanApprovalOverrideOffered(projectDir);
    keepApprovedPlanCopy(projectDir, authority, fingerprint, questions);
    if (source !== null) writeWorkspaceSourceSnapshot(projectDir, STAGE, source);
  });
  appendAuditEntryUnlocked("PLAN_APPROVAL_RECORDED", {
    Stage: STAGE,
    Details: "Approve Plan",
    Checkpoint: "plan-approval",
    "Plan Target": authority.targetId,
    Intent: authority.intentId,
    "Directive Epoch": authority.directiveEpoch,
    "Run floor": authority.runFloor,
    "Approval Fingerprint": fingerprint,
    "Questions File": questionsFile,
    "Questions SHA-256": receipt.questionsSha256,
    "Prompt SHA-256": receipt.promptSha256,
    Session: session,
    "Asked By": "engine",
    ...(words ? { "Person Reply": words } : {}),
    ...(theirLine ? { "Answer Line In File": theirLine } : {}),
    ...(words && messageId ? { "Message Id": messageId } : {}),
    ...(unit !== null ? { Unit: unit, ...claimAttemptFields(projectDir, unit) } : {}),
    ...personGitNameField(projectDir),
  }, projectDir);
  clearPlanApprovalReviewRequest(projectDir, authority.targetId, authority.intentId);
  collectStalePlanApprovalReceipts(projectDir, authority.intentId, authority.targetId, authority.runFloor);
  return {
    ok: true,
    result: { unit, choice: "approve", fingerprint },
    changed,
    ...(rendered !== null ? { notice: rendered } : {}),
  };
}

function requestChangesFor(
  projectDir: string,
  record: PlanApprovalAskRecord,
  unit: string | null,
  session: string,
  feedback: string | undefined,
  words?: string,
  messageId?: string,
): PlanApprovalAskResult {
  const approval = evaluateCodeGenerationApproval(projectDir, { unit });
  const dir = codeGenerationRecordDir(projectDir, unit);
  const questionsPath = join(dir, QUESTIONS_FILE);
  const view = targetView(projectDir, unit, underSummary(projectDir, [unit], changedBeforeApprovalLine(projectDir)));
  const asked = record.targets.find((target) => target.unit === unit);
  const existing = readText(questionsPath);
  const theirLine = answerLineAsFound(
    existing, record.results?.find((result) => result.unit === unit)?.choice, record.mode === "editing",
  );
  const fingerprintLine = /^\[Approval Fingerprint\]:[ \t]*(\S+)/m.exec(existing)?.[1] ?? asked?.fingerprint ?? "";
  const sourceLine = /^\[Planned Source\]:[ \t]*(\S+)/m.exec(existing)?.[1] ?? "unbindable";
  writeFileAtomic(
    questionsPath,
    questionsFileContent(record.question, view, record.choices, fingerprintLine, sourceLine, CHANGES_ANSWER),
  );
  let targetId = "";
  try {
    targetId = codeGenerationTargetId({ unit });
  } catch {
    targetId = "";
  }
  // A plan already built without asking keeps the person's words for its gate.
  if (targetId && planApprovalReviewRequested(projectDir, targetId, record.intentId) &&
    /^\[Answer\]:[ \t]*Plan approval off[ \t]*$/m.test(existing)) {
    requestPlanApprovalReview(projectDir, targetId, record.intentId, feedback ?? "");
  }
  appendAuditEntryUnlocked("QUESTION_ANSWERED", {
    Stage: STAGE,
    Details: "Request Changes",
    Checkpoint: "plan-approval",
    ...(targetId ? { "Plan Target": targetId } : {}),
    Session: session,
    "Asked By": "engine",
    ...(feedback ? { "User Input": feedback } : {}),
    ...(words && words !== feedback ? { "Person Reply": words } : {}),
    ...(theirLine ? { "Answer Line In File": theirLine } : {}),
    ...(words && messageId ? { "Message Id": messageId } : {}),
    ...(unit !== null ? { Unit: unit } : {}),
  }, projectDir);
  return {
    unit,
    choice: "request-changes",
    fingerprint: approval.approvalFingerprint ?? asked?.fingerprint ?? "",
    ...(feedback ? { feedback } : {}),
  };
}

// --- The person's reply, and the conductor's record of it -----------------------
//
// While the question is open, the human-turn hook keeps every message the
// person types, verbatim, from whichever chat it arrives in. The conductor reads
// those words and records the choice the person made with `answer --checkpoint
// plan-approval`. The engine requires a reply since the question was shown,
// records the choice, keeps the person's words with it, and never reads meaning
// into them.

const ASK_REPLIES_MAX = 8;
const ASK_REPLY_MAX_CHARS = 8000;

// A picker answers this question when it offers the question's own choices
// (pickerOffersChoices), however the agent worded the question; several
// picks, or a picker offering anything else, answer some other question. A picker that names no options is matched by its question.
function pickerAsksThisQuestion(picker: PlanApprovalPickerQuestion, record: PlanApprovalAskRecord): boolean {
  if (picker.severalPicks) return false;
  if (!picker.options?.length) return picker.question?.trim() === record.question;
  return pickerOffersChoices(picker.options, record.choices);
}

// What a picker carried back for this question: the box's reply when it asked
// this question alone; in a box of several questions, the reply to the one
// question among them that is this one, never another question's. Null when
// the box answered some other question, asked this one twice, or left it blank.
function pickerReplyToThisQuestion(
  picker: PlanApprovalPickerQuestion,
  record: PlanApprovalAskRecord,
  text: string,
): string | null {
  if (picker.questions === undefined) return pickerAsksThisQuestion(picker, record) ? text : null;
  const own = picker.questions.filter((question) => pickerAsksThisQuestion(question, record));
  return own.length === 1 ? own[0].reply : null;
}

// Once every plan is answered, the question keeps the person's replies only
// while a Request Changes is on record (until next closes it): a correction
// they make is recorded with their words.
function keepsReplies(record: PlanApprovalAskRecord): boolean {
  const answeredAll = record.mode === "ask" &&
    record.targets.every((target) => record.results?.some((result) => result.unit === target.unit));
  return !answeredAll || record.results?.some((result) => result.choice === "request-changes") === true;
}

/** The code plan question is the open step and takes the person's next message as its reply (notePlanApprovalAskReply). */
export function planApprovalTakesReplies(projectDir: string): boolean {
  try {
    const open = currentPlanApprovalAsk(projectDir, "all");
    return open !== null && keepsReplies(open.record);
  } catch {
    return false;
  }
}

// How each plan of the question stands as the person's message comes in. The
// step is the one the question stands for, under their park too. A plan that
// cannot be read now is left out: it never holds up their turn.
function plansAsTheyStand(
  projectDir: string,
  open: { marker: ActiveDirectiveMarker; record: PlanApprovalAskRecord },
): Pick<PlanApprovalAskReply, "plans"> {
  const issued = codeGenerationIssuance(open.marker) ?? undefined;
  const plans: Record<string, string> = {};
  for (const { unit, targetId } of open.record.targets) {
    try {
      const fingerprint = planAsItStands(projectDir, unit, resolveCodeGenerationAuthority(projectDir, { unit }, issued));
      if (fingerprint !== null) plans[targetId] = fingerprint;
    } catch {
      // An approval in this reply is then read against the plan as shown (approveTarget).
    }
  }
  return Object.keys(plans).length > 0 ? { plans } : {};
}

/**
 * The human-turn hook's part while the engine's Plan Approval question is
 * open, or while a park the person asked for stands over it: keep the person's
 * message, for the conductor to read and record the choice it makes. A pick in
 * a question box that offered this question's choices is the host's own
 * structure and is recorded now, except under their park, where only their
 * words are kept until the work is picked up. True when the question kept the
 * reply; false when no question is open or a picker carried no answer to this
 * one.
 */
export function notePlanApprovalAskReply(
  projectDir: string,
  session: string,
  text: string,
  picker?: PlanApprovalPickerQuestion,
  messageId?: string,
): boolean {
  return withAuditLock(projectDir, () => {
    const open = currentPlanApprovalAsk(projectDir, "all", true);
    if (open === null || !keepsReplies(open.record)) return false;
    const { record } = open;
    const asked = picker === undefined ? text : pickerReplyToThisQuestion(picker, record, text);
    if (asked === null) return false;
    const reply = asked.trim();
    if (!reply || isNonAnswer(reply)) return true;
    const replies = [
      ...(record.replies ?? []),
      {
        session: session || "unidentified-session", text: reply.slice(0, ASK_REPLY_MAX_CHARS),
        ...(messageId ? { messageId } : {}),
        ...plansAsTheyStand(projectDir, open),
      },
    ].slice(-ASK_REPLIES_MAX);
    writePlanApprovalAsk(projectDir, { ...record, replies });
    // A grouped change request still needs to know which plan, so the
    // conductor reads that one.
    const pick = picker === undefined ? null : exactOptionPick(reply, record.choices);
    const choice: PlanApprovalAnswerChoice | null = pick === 0 ? "approve"
      : pick === 1 && record.targets.length === 1 ? "request-changes"
      : pick === 2 ? "edit"
      : null;
    if (choice !== null && record.mode !== "editing" && !open.parked) {
      try {
        recordPlanApprovalAnswer(projectDir, session, { choice, exactPick: true });
      } catch {
        // The conductor reads the reply and records it.
      }
    }
    return true;
  });
}

/**
 * Asked where their words belong, the person said the work in progress, which
 * waits on its code plan question: the words they were asked about are its
 * reply. An answer stands on the latest reply the question keeps, so the words
 * are kept once and in the order sent: a copy the question already keeps stays
 * where it is, and once it keeps a reply sent since (or in the same second, as
 * records keep whole seconds) they are no longer the latest and are not kept
 * again. The same routing answer can run again after the person answered the
 * question in a later message. How the plans stood is read here, as `next`
 * runs, not when they wrote: this `next` has just put the question for them on
 * record as they stand.
 */
export function keepRoutedPlanApprovalReply(
  projectDir: string,
  session: string,
  text: string,
  messageId?: string,
): void {
  withAuditLock(projectDir, () => {
    if (messageId !== undefined) {
      const kept = currentPlanApprovalAsk(projectDir, "all")?.record.replies ?? [];
      if (kept.some((reply) => reply.messageId === messageId)) return;
      const sent = readMessage(projectDir, messageId)?.at;
      const sentLater = (reply: PlanApprovalAskReply): boolean => {
        const at = reply.messageId === undefined ? undefined : readMessage(projectDir, reply.messageId)?.at;
        return sent !== undefined && at !== undefined && at >= sent;
      };
      if (kept.some(sentLater)) return;
    }
    notePlanApprovalAskReply(projectDir, session, text, undefined, messageId);
  });
}

export type PlanApprovalAnswerChoice = "approve" | "request-changes" | "edit";

// The person edits the plan files themselves: the question waits in edit mode,
// with no answer recorded, until they say done. Caller holds the audit lock.
function startEditing(projectDir: string, record: PlanApprovalAskRecord): PlanApprovalAnswerResult {
  const next: PlanApprovalAskRecord = { ...record, bound: false, mode: "editing" };
  delete next.lastNotice;
  delete next.replies;
  delete next.results;
  // Their "done" comes in a later reply.
  next.repliesFrom = auditMark(projectDir);
  writePlanApprovalAsk(projectDir, next);
  const files = record.targets.flatMap((target) => {
    const view = targetView(projectDir, target.unit);
    return [view.plan_path, view.instructions_path];
  });
  return {
    complete: false,
    message: `Recorded that the person will edit ${files.join(", ")} themselves. Tell them where the files ` +
      "are, end the turn, and wait for them to say done; then read what they changed and record their choice.",
  };
}

export interface PlanApprovalAnswer {
  choice: PlanApprovalAnswerChoice;
  /** The Units the choice is for; every Unit the question asks about when absent. */
  units?: string[];
  /** What to change, as the conductor read it from their words; absent when they said nothing about it. */
  feedback?: string;
  /** A pick in a question box, so their words say nothing about what to change. */
  exactPick?: true;
  /**
   * Request Changes only: this chat's message the question opened for, proved by the answer command as
   * this chat's own and unspent. Its words answer the question while no reply came after it.
   */
  opening?: { words: string; at: string };
}

const ANSWER_LABELS: Record<PlanApprovalAnswerChoice, string> = {
  approve: "Approve Plan",
  "request-changes": "Request Changes",
  edit: "I'll edit the files",
};

export interface PlanApprovalAnswerResult {
  /** One line for the conductor: what was recorded and what runs next. */
  message: string;
  /** Every Unit the question asked about now has an answer. */
  complete: boolean;
  /** Their approval was recorded for no plan: each one changed after their last reply, or needs a repair first. */
  nothingApproved?: true;
}

/**
 * The conductor records the choice the person made at the engine's open Plan
 * Approval question. Throws when no question is open, when the person has not
 * replied since it was shown, or when a named Unit is not one it asks about.
 */
function humanTurnCount(projectDir: string): number {
  // A turn that was only a command to AIDLC is no reply that could change a pick.
  return readAuditShardEvents(projectDir).filter(isReplyTurn).length;
}

// A Request Changes on record stands until the person replies after it,
// whether they picked it exactly or the conductor read it: their newer reply
// decides, as the conductor reads it. Throws when it still stands. A record
// with no turn count (written before counts were kept) stands.
function assertRequestChangesCanChange(earlier: PlanApprovalAskResult[], turns: number): void {
  const standing = earlier.filter((result) => result.turns === undefined || result.turns >= turns);
  if (standing.some((result) => !result.read)) {
    throw new Error(
      'The person picked "Request Changes" for this plan and has not replied since. Run next to revise it; ' +
        "when they reply that they meant something else, record the choice they made then.",
    );
  }
  if (standing.length > 0) {
    throw new Error(
      "The person has not replied since Request Changes was recorded. End the turn, wait for their reply, then " +
        "record the choice they made.",
    );
  }
}

// The person's newer reply says a recorded Request Changes is not what they
// want now (the conductor's misreading, or a pick they changed): once they have
// replied since it was recorded, their approval is recorded straight away from
// the plan as it stands. Null when there is nothing to correct. Caller holds
// the audit lock.
function correctReadRequestChanges(
  projectDir: string,
  session: string,
  units: Array<string | null> | undefined,
): PlanApprovalAnswerResult | null {
  const record = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
  if (!record?.results || record.mode === "editing") return null;
  const targets: Array<string | null> = units?.length ? units : record.targets.map((target) => target.unit);
  const earlier = record.results.filter((result) => targets.includes(result.unit) && result.choice === "request-changes");
  if (earlier.length === 0 || earlier.length !== targets.length) return null;
  const turns = humanTurnCount(projectDir);
  assertRequestChangesCanChange(earlier, turns);
  // The replies kept since the Request Changes are the correction's words.
  const words = record.replies?.map((reply) => reply.text).join("\n") || undefined;
  const results = record.results.filter((result) => !targets.includes(result.unit));
  const corrected: Array<string | null> = [];
  const unseen: string[] = [];
  for (const unit of targets) {
    const outcome = approveTarget(projectDir, record, unit, session, words, record.replies?.at(-1)?.messageId);
    if (outcome.ok) {
      results.push({ ...outcome.result, read: true, turns });
      corrected.push(unit);
      continue;
    }
    if (!outcome.unseen) throw new Error(outcome.notice);
    results.push(...earlier.filter((result) => result.unit === unit));
    unseen.push(outcome.notice);
  }
  if (corrected.length === 0) {
    return { complete: false, nothingApproved: true, message: [...unseen, unseenPlanStep()].join(" ") };
  }
  const next: PlanApprovalAskRecord = { ...record, results };
  delete next.replies;
  writePlanApprovalAsk(projectDir, next);
  return {
    complete: unseen.length === 0,
    message: [
      `Recorded "Approve Plan" for ${labels(corrected)}, correcting the Request Changes recorded before, with ` +
        "the plan as it stands now.",
      ...(unseen.length > 0 ? [...unseen, unseenPlanStep()] : ["Run next."]),
    ].join(" "),
  };
}

/**
 * The files the conductor may change while the engine's Plan Approval question
 * is open: each plan still waiting for an answer, its plan and its test
 * instructions, and only once the person has replied since the question was
 * shown. An instruction given with an approval ("approve, but add a test")
 * goes into the plan, and `next` then asks about the changed plan.
 * Never the questions file, another plan's files, or code; empty before a
 * reply and while the person edits the files themselves.
 */
export function planApprovalReplyEditableFiles(projectDir: string): string[] {
  try {
    const open = currentPlanApprovalAsk(projectDir, "some");
    const replies = open?.record.replies ?? [];
    if (open === null || open.record.mode !== "ask" || replies.length === 0) return [];
    // Kept words can be a question about the switch ("skip plan approval?"),
    // which is no reply: the files open only after a reply to the question.
    if (open.record.repliesFrom && !repliedSinceShown(projectDir, open.record, open.record.repliesFrom)) return [];
    const answered = new Set((open.record.results ?? []).map((result) => result.unit));
    return open.record.targets.filter((target) => !answered.has(target.unit)).flatMap((target) => {
      const dir = codeGenerationRecordDir(projectDir, target.unit);
      return [join(dir, PLAN_FILE), join(dir, INSTRUCTIONS_FILE)];
    });
  } catch {
    return [];
  }
}

// An engine question with no reply machinery of its own (where the work
// belongs, the new-work offers, which record or plan) is the open question
// from when it is asked until `next` names another step, until the engine
// asks another question after it (a checkpoint or verification question asked
// again, a gate shown again), or until its answer sent their words to other
// work.
interface OpenEngineQuestion {
  version: 1;
  askType: string;
  stateSha256: string;
  askedAt: string;
}

// Whether a question was asked after `since`, the second the one in hand was
// shown: that later question is the open one. A routing answer can only follow
// its question, so the same second counts for it.
function askedAfter(projectDir: string, since: string): boolean {
  return readAuditShardEvents(projectDir).some((row) =>
    QUESTION_ASKED_EVENTS.has(row.event) ? row.timestamp > since
      : row.event === "REQUEST_ROUTED" && row.timestamp >= since);
}

// The Plan Approval question is shown now, in `session`'s chat. Showing the
// same question again keeps when the other chats last saw it; a record from
// before chats were told apart was last shown in any of them.
function shownNow(
  record: PlanApprovalAskRecord | null,
  session: string | undefined,
): Pick<PlanApprovalAskRecord, "issuedAt" | "shownIn"> {
  const issuedAt = isoTimestamp();
  const earlier = record === null ? {} : record.shownIn ?? { "": record.issuedAt };
  return { issuedAt, shownIn: { ...earlier, [session || ""]: issuedAt } };
}

function openEngineQuestionPath(projectDir: string): string {
  return planApprovalRuntimeFile(projectDir, "open-engine-question.json");
}

/** Called once such a question's marker is published. */
export function noteOpenEngineQuestion(projectDir: string, marker: { ask_type?: string; state_sha256: string }): void {
  if (!marker.ask_type) return;
  const record: OpenEngineQuestion = {
    version: 1, askType: marker.ask_type, stateSha256: marker.state_sha256, askedAt: isoTimestamp(),
  };
  writePlanApprovalRuntimeRecord(projectDir, openEngineQuestionPath(projectDir), `${JSON.stringify(record)}\n`);
}

/** When such a question of this type was last put to the person, else null. */
export function engineQuestionPutAt(projectDir: string, askType: string): string | null {
  try {
    const noted = readPlanApprovalRuntimeRecord<OpenEngineQuestion>(openEngineQuestionPath(projectDir), "Open engine question");
    return noted?.askType === askType ? noted.askedAt : null;
  } catch {
    return null;
  }
}

/**
 * The ask type of such an engine question when it is the open step, else null:
 * a message sent now was sent while it was on screen. Structure only (the
 * engine's own ask records); the message's words are the agent's to read.
 */
export function openEngineQuestion(projectDir: string): string | null {
  try {
    const marker = readActiveDirectiveMarker(projectDir, readFileSync(stateFilePath(projectDir), "utf-8"));
    if (
      marker?.version !== 2 || marker.kind !== "ask" || typeof marker.ask_type !== "string" ||
      marker.ask_type === PLAN_APPROVAL_ASK_TYPE || marker.ask_type === GUARD_RECOVERY_ASK_TYPE
    ) {
      return null;
    }
    const noted = readPlanApprovalRuntimeRecord<OpenEngineQuestion>(openEngineQuestionPath(projectDir), "Open engine question");
    if (noted?.version !== 1 || noted.askType !== marker.ask_type || noted.stateSha256 !== marker.state_sha256) {
      return marker.ask_type;
    }
    // Asked over, or answered by the command it handed out: no longer on screen.
    return askedAfter(projectDir, noted.askedAt) || engineAskAnsweredSince(projectDir, marker.ask_type, noted.askedAt)
      ? null
      : marker.ask_type;
  } catch {
    return null;
  }
}

/**
 * The update's question when it was put to `chat` and the message being recorded is that chat's reply to it, else
 * null: a message sent while it was on screen. Put at the chat's start, the agent asks it in its answer to the chat's
 * first message after the mark; put by opencode's step, in the turn under way. Commands in between leave it on
 * screen. Structure only, as openEngineQuestion; which question the message answers is the agent's to read.
 */
export function handedEngineQuestion(projectDir: string, chat: string | null | undefined): string | null {
  const name = updateCommitAskedMark(chat);
  if (name === null) return null;
  try {
    const mark = engineAskMark(projectDir, name);
    if (mark === null) return null;
    // No shard yet when this message is the first row this checkout writes.
    const turns = existsSync(join(projectDir, ...mark.shard.split("/")))
      ? replyTurnsAfter(projectDir, mark, (block) =>
        auditBlockField(block, "Event") === "HUMAN_TURN" && auditBlockField(block, "Session") === chat)
      : [];
    const atStart = runtimeHarnessName(projectDir) !== "opencode";
    if (atStart && turns.length === 0) return null;
    return (atStart ? turns.slice(1) : turns).some((block) => isReplyTurn({ event: "HUMAN_TURN", block }))
      ? null
      : UPDATE_COMMIT_ASK;
  } catch {
    return null;
  }
}

/**
 * The person sent the words of this message to separate new work, to a
 * reshape, or to park the work, or sent them in a chat that was not shown the
 * question as it stands: the code plan question of this piece of work keeps
 * none of them as its reply.
 */
export function withdrawPlanApprovalReplies(projectDir: string, which: { messageId: string }): void {
  const drop = (reply: PlanApprovalAskReply): boolean => reply.messageId === which.messageId;
  withAuditLock(projectDir, () => {
    const record = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
    if (record === null || !record.replies?.some(drop)) return;
    writePlanApprovalAsk(projectDir, { ...record, replies: record.replies.filter((reply) => !drop(reply)) });
  });
}

/**
 * Whether the open Plan Approval question already holds a reply of the
 * person's, kept since it was shown, that no answer records yet: their words
 * are for the conductor to read as their choice, not a reason to ask again.
 */
export function planApprovalKeptReplyWaits(projectDir: string): boolean {
  try {
    const open = currentPlanApprovalAsk(projectDir);
    return open !== null && open.record.mode === "ask" && (open.record.replies?.length ?? 0) > 0 &&
      (open.record.repliesFrom === undefined || repliedSinceShown(projectDir, open.record, open.record.repliesFrom));
  } catch {
    return false;
  }
}

/**
 * Whether a Request Changes is on record for a plan in this piece of work, so an
 * approval the conductor records goes to the engine's question, which corrects
 * a misread or says the person picked it.
 */
export function planApprovalCorrectionPending(projectDir: string): boolean {
  try {
    const record = readPlanApprovalAsk(projectDir, intentIdFor(projectDir));
    return record?.results?.some((result) => result.choice === "request-changes") ?? false;
  } catch {
    return false;
  }
}

export function recordPlanApprovalAnswer(
  projectDir: string,
  session: string,
  answer: PlanApprovalAnswer,
): PlanApprovalAnswerResult {
  return withAuditLock(projectDir, () => {
    const open = currentPlanApprovalAsk(projectDir, "all");
    if (open === null) {
      const corrected = answer.choice === "approve" ? correctReadRequestChanges(projectDir, session, answer.units) : null;
      if (corrected) return corrected;
      throw new Error("No Plan Approval question is open. Run next.");
    }
    const { record } = open;
    // The message the question opened for already asked for a change ("go
    // back to code generation: also accept -S"): with nothing answered on the
    // question, no reply since it was shown, and no plan question answered
    // since the message, it is the person's Request Changes for this question
    // alone. An approval needs a reply after the question.
    const asked = answer.choice === "request-changes" ? answer.opening : undefined;
    const opening = asked && record.mode === "ask" && !record.replies?.length && !record.results?.length &&
        record.repliesFrom && !repliedSinceShown(projectDir, record, record.repliesFrom) &&
        !readAuditShardEvents(projectDir).some((row) => row.event === "QUESTION_ANSWERED" &&
          auditBlockField(row.block, "Checkpoint") === "plan-approval" && row.timestamp >= asked.at)
      ? { session: session || "unidentified-session", text: asked.words.slice(0, ASK_REPLY_MAX_CHARS) }
      : null;
    const replies = opening === null ? record.replies ?? [] : [opening];
    const answeredBefore = record.mode === "ask" &&
      record.targets.every((target) => record.results?.some((result) => result.unit === target.unit));
    // Replies kept after every plan was answered are for a correction.
    if (replies.length === 0 || answeredBefore) {
      // Their exact pick may already be recorded: the same choice is done; a
      // different one would overrule what they picked.
      const units = record.targets.map((target) => target.unit);
      const recorded = record.results ?? [];
      const answeredAll = record.mode === "editing" || units.every((unit) => recorded.some((result) => result.unit === unit));
      if (answeredAll && recorded.length + (record.mode === "editing" ? 1 : 0) > 0) {
        // What is recorded for the plans this answer names (every plan when it
        // names none): approving the one plan in Request Changes is a change.
        const picked = recorded.filter((result) => result.unit !== null && answer.units?.includes(result.unit));
        const named = picked.length > 0 ? picked : recorded;
        const recordedAs = (result: PlanApprovalAskResult): PlanApprovalAnswerChoice =>
          result.choice === "request-changes" ? "request-changes" : "approve";
        const differs = named.find((result) => recordedAs(result) !== answer.choice);
        const theirs: PlanApprovalAnswerChoice = record.mode === "editing" ? "edit"
          : differs ? recordedAs(differs) : answer.choice;
        if (theirs === answer.choice) {
          return { complete: true, message: `The person's choice, "${ANSWER_LABELS[theirs]}", is already recorded. Run next.` };
        }
        // Nothing is built while the question is open: "I'll edit the files"
        // after an answer is their latest word, and the editing starts now. It
        // needs a reply of theirs after that answer was recorded.
        if (answer.choice === "edit") {
          const turns = humanTurnCount(projectDir);
          if (recorded.some((result) => result.turns === undefined || result.turns >= turns)) {
            throw new Error(
              `The person's choice, "${ANSWER_LABELS[theirs]}", is recorded and they have not replied since. ` +
                "Record \"I'll edit the files\" when they say so in a reply after it.",
            );
          }
          return startEditing(projectDir, record);
        }
        const corrected = answer.choice === "approve"
          ? correctReadRequestChanges(projectDir, session, named
            .filter((result) => result.choice === "request-changes").map((result) => result.unit))
          : null;
        if (corrected) return corrected;
        throw new Error(
          `"${ANSWER_LABELS[theirs]}" is recorded for this plan question. Run next; if the person's reply since ` +
            'changes that, record "Review the plan" and the question comes back.',
        );
      }
      // From their own terminal no reply can be kept, so name the step that
      // works there: they read the plan and build it without the question.
      // A team's strict Guard Policy keeps plan approval on, so the switch
      // would be refused: name that line, and answering in a chat.
      throw new Error(!personAtOwnTerminal(projectDir)
        ? "The person has not replied to the plan question since it was shown. End the turn, wait for their " +
          "reply, then record the choice they made."
        : memoryStrictHoldsGuardPolicy(projectDir)
        ? "AI-DLC cannot see a chat in this terminal, so it cannot keep your answer to the plan question. " +
          `${fenceSwitchSentence(projectDir, "plan-approval")} To answer the question, open this folder in your ` +
          "AI tool and reply to it there."
        : "AI-DLC cannot see a chat in this terminal, so it cannot keep your answer to the plan question. To build " +
          "the plan from this terminal, read it, then turn plan approval off for this work: run " +
          `\`${aidlcDispatcherInvocation("config set guard.plan-approval off")}\` with AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1 ` +
          "set, then run next.");
    }
    // Words kept since the question can be a question or a command to AIDLC
    // ("skip plan approval?"), which answers nothing: a choice needs a reply.
    if (opening === null && record.repliesFrom && !repliedSinceShown(projectDir, record, record.repliesFrom)) {
      throw new Error(
        "The person has not answered the plan question since it was shown: their message since then was a " +
          "question or a command to AIDLC, not an answer. Answer them and end the turn. If they want plan approval " +
          `off for this work, run \`${aidlcDispatcherInvocation("config set guard.plan-approval off")} --message ` +
          `'${MESSAGE_SLOT}'\`${messageFill(projectDir, ["plan-approval off"])}, and say so in one line. Then record the choice they make.`,
      );
    }
    // Their words, whole: what to change when they asked for changes.
    const words = replies.map((reply) => reply.text).join("\n");
    const latest: PlanApprovalAskReply = replies[replies.length - 1];
    const messageId = latest.messageId;
    const who = session || replies[replies.length - 1].session;
    const units = record.targets.map((target) => target.unit);
    const answered = new Set((record.results ?? []).map((result) => result.unit));
    let chosen: Array<string | null>;
    if (answer.units && answer.units.length > 0) {
      const unknown = answer.units.filter((unit) => !units.includes(unit));
      if (unknown.length > 0) {
        throw new Error(
          `The plan question asks about ${labels(units)}, not ${unknown.map((unit) => `unit "${unit}"`).join(", ")}.`,
        );
      }
      chosen = answer.units;
    } else {
      chosen = units.filter((unit) => !answered.has(unit));
    }
    if (answer.choice === "approve") {
      const standing = (record.results ?? []).filter((result) =>
        chosen.includes(result.unit) && result.choice === "request-changes");
      if (standing.length > 0) assertRequestChangesCanChange(standing, humanTurnCount(projectDir));
    }
    const next: PlanApprovalAskRecord = { ...record, bound: false };
    delete next.lastNotice;
    if (answer.choice === "edit") return startEditing(projectDir, record);
    const results: PlanApprovalAskResult[] = (record.results ?? []).filter((result) => !chosen.includes(result.unit));
    const approved: Array<string | null> = [];
    const edited: Array<string | null> = [];
    const unseen: Array<string | null> = [];
    const notices: string[] = [];
    const failures: string[] = [];
    for (const unit of chosen) {
      if (answer.choice === "request-changes") {
        // What to change is the agent's reading of their words, passed after the
        // choice; their words stay whole beside it. With none, the revision
        // step asks them what should change.
        results.push(requestChangesFor(projectDir, record, unit, who, answer.feedback?.trim() || undefined, words, messageId));
        continue;
      }
      const outcome = approveTarget(projectDir, record, unit, who, words, messageId);
      if (outcome.ok) {
        results.push(outcome.result);
        approved.push(unit);
        if (outcome.changed) edited.push(unit);
        if (outcome.notice) notices.push(outcome.notice);
      } else if (outcome.result) {
        results.push(outcome.result);
        notices.push(outcome.notice);
      } else if (outcome.unseen) {
        unseen.push(unit);
        notices.push(outcome.notice);
      } else {
        failures.push(outcome.notice);
      }
    }
    if (failures.length > 0 && approved.length === 0 && notices.length === 0) {
      throw new Error(failures[0]);
    }
    const waiting = units.filter((unit) => !unseen.includes(unit) && !results.some((result) => result.unit === unit));
    // The question stays as it is, with their replies, until `next` shows the
    // changed plan. Their edit turn ended with the reply: left standing, `next`
    // would ask for that same answer again.
    if (unseen.length > 0 && unseen.length === chosen.length) {
      if (record.mode === "editing") writePlanApprovalAsk(projectDir, { ...record, mode: "ask" });
      return { complete: false, nothingApproved: true, message: [...notices, unseenPlanStep(waiting)].join(" ") };
    }
    // Any answer can change once the person replies again: the turn count says
    // when it was recorded, and `read` marks the conductor's reading.
    const turns = humanTurnCount(projectDir);
    for (const result of results) {
      if (chosen.includes(result.unit)) Object.assign(result, answer.exactPick ? { turns } : { read: true, turns });
    }
    next.results = results;
    next.mode = "ask";
    delete next.pendingChange;
    const complete = units.every((unit) => results.some((result) => result.unit === unit));
    if (complete) delete next.replies;
    writePlanApprovalAsk(projectDir, next);
    const recorded = answer.choice === "approve"
      ? (approved.length > 0
        ? `Recorded "Approve Plan" for ${labels(approved)}` +
          (edited.length > 0 ? `, with the plan as it stands now (${labels(edited)} changed since it was shown)` : "")
        : "Nothing was approved")
      : `Recorded "Request Changes" for ${labels(chosen)}`;
    const rest = waiting.length === 0 ? "Run next." : `Record the person's choice for ${labels(waiting)} too, then run next.`;
    return {
      complete,
      ...(answer.choice === "approve" && approved.length === 0 ? { nothingApproved: true as const } : {}),
      message: (unseen.length > 0
        ? [...(approved.length > 0 ? [`${recorded}.`] : []), ...notices, unseenPlanStep(waiting)]
        : [`${recorded}.`, rest, ...notices]).join(" "),
    };
  });
}

// --- "Review the plan first" after the build started -----------------------------
//
// With plan approval off, "review the plan first" can arrive while that plan is
// already being built. The build finishes; then the person sees the plan beside
// what was built, and nothing else starts until they answer. At that target's
// own gate the plan rides on the gate as a notice, and the gate's answer decides
// (Request Changes there sends it back with their words). Anywhere else, the
// engine asks about that plan before any other work starts.

function isGateFor(directive: Directive, unit: string | null): boolean {
  if (directive.kind === "present-gate") return directive.stage === STAGE;
  if (directive.kind === "run-stage" && directive.stage === STAGE) {
    // A swarm batch checkpoint reviews the whole batch the Unit was built in.
    if (directive.swarm_checkpoint !== undefined) return true;
    return (directive.gate_only === true || directive.construction_checkpoint !== undefined) &&
      (directive.unit ?? null) === unit;
  }
  return false;
}

function holdsWork(directive: Directive): boolean {
  return directive.kind === "run-stage" || directive.kind === "invoke-swarm" ||
    directive.kind === "present-gate" || directive.kind === "dispatch-subagent";
}

function builtPlanNotice(projectDir: string, review: PendingPlanReview): string {
  const view = targetView(projectDir, review.unit);
  const summary = view.summary.length > 0 ? ` It says: ${view.summary.join("; ")}.` : "";
  const words = review.feedback ? ` You asked for changes: "${review.feedback}". Choose Request Changes here to send it back with them.` : "";
  return `You asked to review the plan for ${targetLabel(review.unit)} while it was being built. Here it is beside what was built: ` +
    `${view.plan_path}.${summary}${words || " Approving here keeps it; Request Changes sends it back with your words."}`;
}

/**
 * The directive `next` emits, adjusted for a "review the plan first" that came
 * in while that plan was being built. Read-only; clears nothing.
 */
export function withBuiltPlanReviews(projectDir: string, directive: Directive): Directive {
  if (!holdsWork(directive)) return directive;
  const intentId = intentIdFor(projectDir);
  const pending = pendingBuiltPlanReviews(projectDir, intentId);
  if (pending.length === 0) return directive;
  const atGate = pending.filter((review) => isGateFor(directive, review.unit));
  if (atGate.length > 0) {
    directive.change_notices = [
      ...(directive.change_notices ?? []),
      ...atGate.map((review) => builtPlanNotice(projectDir, review)),
    ];
    return directive;
  }
  // Their own plan beat asks through the router; a Unit whose words are
  // already kept waits for its gate.
  const ownBeat = isPlanApprovalBeat(directive)
    ? directive.kind === "run-stage" ? [directive.unit ?? null] : directive.units
    : [];
  const held = pending.filter((review) => review.feedback === undefined && !ownBeat.includes(review.unit));
  if (held.length === 0) return directive;
  const units = held.map((review) => review.unit);
  return planApprovalAskDirective(projectDir, units, {
    question: units.length === 1
      ? `${targetLabel(units[0])} was built from this plan while plan approval was off. Keep it?`
      : `These ${units.length} plans were built while plan approval was off. Keep them?`,
    editing: false,
    note: "The person asked to review this plan while it was being built. Show it beside what was built; nothing else starts until they answer.",
  });
}

/** Called when a gate carrying a built-plan notice is published: the review has been shown. */
export function settleBuiltPlanReviews(projectDir: string, directive: Directive): void {
  if (!holdsWork(directive)) return;
  const intentId = intentIdFor(projectDir);
  // A review that named no plan waits for the next plan beat. Other work handed
  // over means no plan is about to be built, so it is not carried further.
  if (!isPlanApprovalBeat(directive)) clearPlanApprovalReviewRequest(projectDir, nextPlanReviewId(intentId), intentId);
  for (const review of pendingBuiltPlanReviews(projectDir, intentId)) {
    if (isGateFor(directive, review.unit)) clearPlanApprovalReviewRequest(projectDir, review.targetId, intentId);
  }
}

// --- "Review the plan" ---------------------------------------------------------
//
// The person asks to look at a plan before it is built, in their own words; the
// conductor reads that and records it (`answer --checkpoint plan-approval
// --details "Review the plan"`). The engine keeps the request and honors it:
// the next `next` asks for approval before that plan is built.

/**
 * A rules part's route, read only when it is the payload its receipt was
 * minted for: the marker is a file in the workspace. `unit` is the signed Unit
 * (`p` says the step has one; `u` names it); the marker's own top-level Unit is
 * not covered by the receipt, so it never decides the target. `built` names
 * the targets when the part delivers a step after the build (the completion
 * gate, every Unit built, a Unit or swarm checkpoint, the settled swarm), and
 * is null for a plan or build step. Null when the payload is missing or edited.
 */
function signedPartRoute(
  projectDir: string,
  marker: ActiveDirectiveMarker,
): { unit: string | null; built: Array<string | null> | null } | null {
  const payload = marker.steering_payload;
  if (!payload) return null;
  const receipt = marker.steering_payload_receipt;
  const keyPath = steeringTokenKeyPathFor(projectDir, stateFilePath(projectDir));
  if (typeof receipt !== "string" || !steeringPayloadAuthenticAt(keyPath, payload, receipt)) return null;
  const unit = payload.p === true && typeof payload.u === "string" ? payload.u : null;
  const batch = payload.y as { units?: unknown } | undefined;
  if (payload.o !== true && payload.z !== true && payload.t !== true && payload.j === undefined && batch === undefined) {
    return { unit, built: null };
  }
  const units = Array.isArray(batch?.units) ? batch.units : [];
  const named = units.length > 0 && units.every((member) => {
    try {
      return typeof member === "string" && codeGenerationTargetId({ unit: member }).length > 0;
    } catch {
      return false;
    }
  });
  return { unit, built: named ? units as string[] : [unit] };
}

// The rows that say where the stage (or a Unit of it) stands.
const STAGE_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  "STAGE_STARTED", "STAGE_AWAITING_APPROVAL", "STAGE_REVISING", "STAGE_COMPLETED",
  "STAGE_SKIPPED", "GATE_APPROVED", "GATE_REJECTED",
]);

/**
 * Whether Code Generation's completion gate for `unit` (or the stage) is in
 * front of the person: its latest lifecycle row is the presentation. The engine
 * issues that gate as a run-stage, so the directive kind alone cannot say.
 */
function atCompletionGate(projectDir: string, unit: string | null): boolean {
  let latest: string | null = null;
  for (const row of readAuditShardEvents(projectDir)) {
    if (!STAGE_LIFECYCLE_EVENTS.has(row.event) || auditBlockField(row.block, "Stage") !== STAGE) continue;
    if (unit !== null && auditBlockField(row.block, "Unit") !== unit) continue;
    latest = row.event;
  }
  return latest === "STAGE_AWAITING_APPROVAL";
}

/**
 * The person asked to review the plan while code generation may keep
 * building (an approved plan, or plan approval off). The next `next` asks for
 * approval again before anything else runs. Returns what to tell the person,
 * or null when no Code Generation plan step is in play.
 */
export function requestPlanApprovalReviewNow(projectDir: string): string | null {
  return withAuditLock(projectDir, () => {
    const state = runStateContent(projectDir);
    if (state === null) return null;
    const marker = readActiveDirectiveMarker(projectDir, state);
    const current = marker?.version === 2 ? marker : null;
    if ((current?.stage ?? getField(state, "Current Stage")?.trim()) !== STAGE) return null;
    // The plan(s) the current directive names, whatever it is: a rules part is
    // the run-stage on its way, and a directive a compacted chat must re-read,
    // or a question about a Unit, keeps its Unit(s). A pause, or a question
    // that names no plan, leaves it to the plan the next `next` routes. A rules
    // part whose route checks out names its own Unit; the marker's top-level
    // Unit is not covered by its receipt.
    const runStage = current?.kind === "run-stage" || current?.kind === "load-steering";
    const signed = current?.kind === "load-steering" ? signedPartRoute(projectDir, current) : null;
    const units: Array<string | null> = signed
      ? [signed.unit]
      : current?.unit !== undefined
        ? [current.unit]
        : current?.units?.length ? current.units : runStage ? [null] : [];
    // A part on its way to a step that follows the build cannot show the plan
    // before anything is built: the code already is. Not every such step has a
    // person reviewing it (an autonomous checkpoint, the settled swarm), so the
    // plan is shown now, while the person is asking.
    // The stage's own completion gate comes after the build too.
    const gate = signed === null && current?.kind === "run-stage" && atCompletionGate(projectDir, current.unit ?? null);
    const built = signed?.built ?? (gate ? [current.unit ?? null] : null);
    if (built !== null) {
      const plans = built.map((unit) =>
        toPosix(relative(projectDir, join(codeGenerationRecordDir(projectDir, unit), PLAN_FILE))));
      return `The code for ${labels(built)} is already built from its plan, so show them the plan now ` +
        `(${plans.join(", ")}), then carry on with ` + (signed?.built ? "the step that is arriving." : "this gate.");
    }
    const intentId = current ? current.intent_uuid ?? "bare-space" : intentIdFor(projectDir);
    try {
      requestPlanApprovalReviews(
        projectDir,
        units.length > 0 ? units.map((unit) => codeGenerationTargetId({ unit })) : [nextPlanReviewId(intentId)],
        intentId,
      );
    } catch (error) {
      return `The request to review the plan could not be recorded (${errorMessage(error)}), so nothing ` +
        "changed. Tell the person, then record it again.";
    }
    // The person looks again: an answer recorded for these plans before (a
    // misread, or one they changed their mind about) no longer decides them,
    // and the question shown again is a fresh one, answered only by a reply
    // after it.
    const asked = readPlanApprovalAsk(projectDir, intentId);
    // A request that names no plan is about the question on record, if any.
    const looked: Array<string | null> = units.length > 0 ? units : (asked?.targets.map((target) => target.unit) ?? []);
    if (asked && (asked.results?.some((result) => looked.includes(result.unit)) ||
      asked.targets.some((target) => looked.includes(target.unit)))) {
      const results = (asked.results ?? []).filter((result) => !looked.includes(result.unit));
      const reopened: PlanApprovalAskRecord = {
        ...asked, askId: randomBytes(16).toString("hex"), ...shownFromNow(projectDir), bound: true,
      };
      delete reopened.replies;
      // A fresh question: the next showing records it under a new id.
      delete reopened.questionId;
      if (results.length > 0) reopened.results = results; else delete reopened.results;
      writePlanApprovalAsk(projectDir, reopened);
      // The answer on each file's `[Answer]:` line was the engine's own record
      // of the choice it is now withdrawing. Clear it, so the fresh question is
      // answered only by what the person writes or says next, and the engine's
      // own line is never read back to them as theirs.
      for (const unit of looked) {
        const path = join(codeGenerationRecordDir(projectDir, unit), QUESTIONS_FILE);
        const questions = readText(path);
        if (!questions.trim() || !answerWrittenInFile(questions)) continue;
        try {
          writeFileAtomic(path, questions.replace(/^\[Answer\]:[ \t]*.*$/m, "[Answer]:"));
        } catch {
          // The question is asked again either way; the file is the record.
        }
      }
    }
    return `Recorded that the person wants to review the plan${units.length > 0 ? ` for ${labels(units)}` : ""}. ` +
      "Run next: the plan is shown for approval before anything else is built.";
  });
}
