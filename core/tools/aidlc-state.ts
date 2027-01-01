import { constructionPolicyRecovery, renderEngineInvocation } from "./aidlc-guard-operation.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { keepSourceNotes } from "./aidlc-source-file-record.ts";
import { CHECKPOINT_GLOSS } from "./aidlc-guard-fences.ts";
import { git, inProject, isGitRepo, projectInRepo } from "./aidlc-git.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { appendAuditEntry, appendAuditEntryUnlocked, errorLoggedLine } from "./aidlc-audit.ts";
import {
  APPROVAL_GATE_CHOICES, ASK_WHAT_CHANGES, changeWaitsForTheirWords, stripRecommendedDecorator,
} from "./aidlc-reply-reader.ts";
import { putBackBeforePick, sayWritesDuringWork } from "./aidlc-before-pick.ts";
import { buildStartListing, keepParkListing, remoteBranchCopies, unitSourceManifests, withPlacesLinkedLate } from "./aidlc-brought-files.ts";
import {
  approvalDispositionField,
  findingNeverShown,
  keepLeftOpenLine,
  LaterStageFindingRejection,
  NamedFindingRefusal,
  type NamedFindings,
  rejectedFindingDispositionField,
  REVIEW_FINDING_DISPOSITIONS_FIELD,
  teamUnitGateStages,
} from "./aidlc-review-brief.ts";
import {
  activeIntent,
  activeIntentUuid,
  activeSpace,
  approvedTogetherCover,
  APPROVED_TOGETHER_WITH_FIELD,
  approvedTogetherWithField,
  approvesTogetherFields,
  approvesTogetherStages,
  openGateApprovesTogether,
  unitOpenCheckpoints,
  auditBlockField,
  clearGateWords,
  GATE_WORDS_SPENT_BY,
  authorizedVerificationCommand,
  verificationCommandDetails,
  readVerificationCommandFile,
  withdrawProtectedQuestions,
  VERIFICATION_COMMAND_CHECKPOINT,
  verificationCommandRecovery,
  constructionPolicyReceipt,
  swarmNeedsStageMajor,
  leftOutLine,
  isPersonAskedSkipReason,
  auditShardName,
  appendSlug,
  appendUnderHeading,
  artifactFilename,
  ensureHeading,
  BLOCKING_SENSOR_OVERRIDE_CHOICE,
  blockingSensorPicks,
  optionsList,
  shellArg,
  BLOCKING_SENSOR_OVERRIDE_DECISION,
  BLOCKING_SENSOR_OVERRIDE_OPTIONS,
  blockingSensorOverrideReport,
  hasBlockingSensorOverrideAuthorization,
  committedTextSha256,
  writeRecordFileNoFollow,
  recordFileTargetOrThrow,
  readRegularFileNoFollowOrThrow,
  BoltIdentityError,
  type CheckboxState,
  checkSummaryConfirmationEvidence,
  type AcceptedChange,
  governedChangeControl,
  guardPolicyAcceptsChanges,
  editedReviewNotice,
  dictatedReviewNotice,
  noReviewerNotice,
  recordAcceptedChanges,
  inertPath,
  resolveChangeControl,
  resolveCeremony,
  claimAttemptFields,
  boltAbortedFields,
  reviewAttemptWindow,
  codekbDir,
  codekbRepoName,
  codekbStoreIsCurrent,
  countCheckboxes,
  currentSwarmSourceMergeChain,
  currentSwarmAttemptObligations,
  emitError,
  type EmitErrorMessage,
  errorMessage,
  evaluateGuardRefusal,
  eventMatchesClaimAttempt,
  extractMarkdownSection,
  filterProducesByKind,
  findStageBySlug,
  isPerUnitStage,
  findAllEvents,
  firstInScopeStageOfPhase,
  firstPlannedStageOfPhase,
  formatReceivedReply,
  freshReviewReceipts,
  unchangedChangeRequest,
  REVIEW_KEPT_FIELD,
  GATE_SKIPPED_STAGES_FIELD,
  getField,
  guardRecoveryAnswerAdmits,
  readActiveDirectiveMarker,
  guardRecoveryAskSelected,
  SKELETON_STANCES,
  guardRecoveryFeedbackStatus,
  CONDUCTOR_SUMMARY_FIELD,
  selectedGuardRecoveryRemedyAction,
  answeredBeforeShownStep,
  gateOutputWriting,
  shownLastWrittenAt,
  type ShownWriting,
  messageRetryStep,
  personCommandedSinceGateShown,
  personRepliedSinceGateShown,
  personRepliedSincePresentation,
  ownShardRows,
  unshownGateReplyStands,
  personsGateReply,
  windowMessageIds,
  personsWordsText,
  repliedSinceStageStart,
  stageStartFloorRefusal,
  resolveInvokingSessionId,
  type GuardAttemptState,
  type StageEntry,
  type GuardRefusal,
  guardRefusalOutput,
  guardAttemptState,
  humanAuthorityState,
  hasUnsafeSingleLineCharacter,
  holdsAuditLock,
  COMMAND_TURN_SENTENCE,
  commandAtPersonsTerminal,
  commandTurnHint,
  humanRepliedSinceGate,
  humanPresenceGuardDisabled,
  personMayApproveOverUnfinishedReview,
  humanTurnMintAllowed,
  hookActivation,
  hookChildEnv,
  fenceSwitchSentence,
  decideFence,
  ENGINE_OWNED_STATE_TRANSITIONS,
  guardStandAsideSpeaks,
  guardStoodAsideLine,
  recordGuardStoodAside,
  unattendedHumanPresenceHint,
  intentRepos,
  isGitRepoDir,
  isValidRepoName,
  repoDir,
  isAutonomousConstructionGate,
  approvedConstructionUnits,
  constructionCheckpointGaps,
  constructionSkeletonOn,
  isConstructionSwarmEnabled,
  isAutonomousMode,
  isAutonomousSwarmStage,
  isTeamUnitOwnership,
  isNonAnswer,
  isRegularFile,
  isoTimestamp,
  KNOWN_CODEKB_STAGES,
  codekbStageRepos,
  missingCodekbArtifacts,
  unitLifecycleRunFloorForProject,
  unitScopedLifecycleFloors,
  loadScopeMapping,
  loadStageGraph,
  nextInScopeStage,
  unitSkippedUnits,
  PHASE_NUMBERS,
  PHASES,
  parseCheckboxes,
  parseRefsList,
  parseStateStageSuffixes,
  pipelineLinkEvidence,
  pipelineLinkRecord,
  pipelineLinkWayOn,
  owedPipelineLinks,
  effectiveSupportAgentsForProject,
  producesArtifactFile,
  summaryOwnedReviewInput,
  readAllAuditShards,
  readApplicableTeamUnitScopeStamp,
  readAuditShardEvents,
  sortAttemptEvents,
  readStateFile,
  ROUTE_CHECK_ENV,
  readUnitMergeTransaction,
  readUnitGateRhythm,
  UNIT_GATE_RHYTHM_FIELD,
  readUnitScopeStamp,
  otherOpenWorkClaims,
  recordDir,
  recoveryGuidance,
  requestChangesResetIsExecutable,
  relativeCodekbDir,
  relativeMemoryPath,
  relativeRecordDir,
  removeField,
  removeSlug,
  replaceSection,
  resolveBoltDag,
  constructionCheckpointsApply,
  resolveBoltIdentity,
  requireLiveClaimForTeamUnit,
  reviewArtifactFingerprint,
  reviewerGateGuardDisabled,
  resolveReviewClass,
  resolveProjectFlag,
  resolveWorkflowSelection,
  sourceClaimCovers,
  readUnitSourceManifest,
  aidlcOwnedSourceKey,
  mainCheckoutChangeAllowed,
  sourceBaselineAuditFields,
  sourceListingEntriesEqual,
  resolveProjectDir,
  resolveStage,
  setCheckbox,
  setField,
  setFieldStrict,
  requestChangesReportCommand,
  PERSON_ASKED_SKIP_REASON,
  harnessDir,
  setOrInsertField,
  setPhaseProgress,
  singleStageAttemptIsOpen,
  stagesInScope,
  stateFilePath,
  swarmConvergedUnits,
  teamUnitGateStatus,
  unclaimableIgnoredSourceKeys,
  registryExcludedSourceKeys,
  sourceKeyRegistryFiles,
  renderChangedPaths,
  renderSourcePathKeys,
  unitCompletedReceipts,
  unitDependencyPath,
  unitGateStatus,
  unitLifecycleReceiptsInUse,
  unitMajorConstructionStageSlugs,
  unitParkedPath,
  unitPlainName,
  type AuditShardEvent,
  type UnitGateScope,
  updateIntentStatus,
  usesStageLevelPerUnitArtifacts,
  validateLiveUnitScope,
  validateUnitName,
  validScopes,
  withAuditLock,
  worktreeDocsDir,
  worktreeStateFilePath,
  sameWorkspaceSource,
  recordedSourceListingUnderCurrentBoundary,
  isLinkTargetListingKey,
  sourceListingChangedKeys,
  splitSourcePathKey,
  workspaceSourceState,
  withWorkspaceSourceStateCache,
  writeStateFile,
  writeUnitScopeStamp,
  answerModeStageStartedFields,
  keepActiveDirectiveOverSettingWrite,
  keepPlanApprovalAskOverStateWrite,
  recordHookDrop,
  engineDir,
  currentStageSourceBaseline,
  discoverSiblingRepos,
  latestMainWorkflowStageRunFloorForProject,
  latestSensorResults,
  noReviewerFinishedSinceReview,
  stageJumpReaches,
  resolveGuardPolicy,
  sourceChangedOutsideAidlc,
  SOURCE_FINGERPRINT_HARD_EXCLUDED_DIRS,
  isReadOnlyEngineProbe,
  type WorkspaceSourceState,
  hasRealGitEntry,
  readRecordedSourceCheckouts,
  sourceBoundaryRepairStep,
  sourceWalkReach,
  UNIT_NAME_REGEX,
  attemptEventDefinitelyBefore,
  resolveAuditProjectPath,
  swarmWorkerWorktreeMeta,
  UNIT_NAME_PLACEHOLDER,
  effectivePlanAction,
} from "./aidlc-lib.js";
import { chatTookStepHere, reviewStageOf, setRunningStateCommandArgv, withdrawnTurnPositions } from "./aidlc-record-core.ts";
import { personGitNameField } from "./aidlc-git-name.ts";
import { projectDirArgument } from "./aidlc-recorded-switches.ts";
import { decisionFileFor } from "./aidlc-decision-file.ts";
import {
  mainCheckoutChangeStep, personTurnStands, proveMessage, readMessage, requestMessageStep, settingAskedIn, standingPersonTurn,
} from "./aidlc-message-store.ts";
import {
  landingListUncheckedLine, STAGE_START_UNAVAILABLE, stageStartHeldLine, stageStartUncheckedLine, swarmSourceChangedSince,
  teamGuardPolicyLock,
} from "./aidlc-swarm-source.ts";
import { memoryDirFor, PATH_SET_SENSOR_IDS, STAGE_WIDE_SENSOR_IDS, templateEligibleArtifacts, withStageProgressRow } from "./aidlc-graph.ts";
import { generateFireId, recordUnfinishedFire, sensorMatchesPath, unfinishedFire } from "./aidlc-sensor-record.ts";
import { buildOutBlockedLine, buildOutHomeLocation, buildWaitsForPush, earlyStartBrought, HOME_LOCATION_FIELD, homeLocation, workspaceHomeLocation } from "./aidlc-unit-teams.js";
import { recordHomeLocation, unitPlanApproved } from "./aidlc-state-upgrade.ts";
import { unitProgressSectionRange } from "./aidlc-unit-landing.ts";
import { artifactReusedFields, inspectRequiredArtifactInstances } from "./aidlc-artifact-resolution.ts";
import { aidlcDispatcherInvocation, aidlcToolInvocation, bunLaunchFlags, compiledExecutable, entrySkillInvocation, isCompiledExecutable, memoryLinkRefusal, quoteCommandArgument, syncFolderClause } from "./aidlc-runtime-paths.ts";
import { markdownBlocks, projectVisibleMarkdownLines } from "./aidlc-markdown.ts";
import { newlineOf } from "./aidlc-distribution.ts";
import { type EngineUnitDirective, engineRouteCheckFailure, readEngineUnitDirective, reviewHasUnseenFinding, routesUnitStep, routesWave } from "./aidlc-log.ts";
import {
  stageLabel,
  stageValidationAuditFields,
  unitInputGaps,
  VALIDATION_WARNING_FIELD,
} from "./aidlc-validity.ts";
import {
  stageUsageAuditFields,
  workflowUsageAuditFields,
} from "./aidlc-usage.ts";
import { codeGenerationCompletionPlanWaits, deriveTeamUnitProgressModel, SWITCH_CHECKS_OFF_CHOICE } from "./aidlc-orchestrate.ts";
import {
  askedQuestionFields,
  commandChat,
  gateQuestion,
  QUESTION_ID_FIELD,
  questionShows,
  shownAgainFields,
} from "./aidlc-questions.ts";
import { codeGenerationPlanWaitsStep, parkedByThePerson, parkLifted, promotableTestingPosture } from "./aidlc-testing-posture.ts";
import {
  askWhoLeads,
  ledFromElsewhere,
  leadsKeptPlan,
  leadsSettingOnPlan,
  leadWordFields,
  planHomeAddress,
  recordIntegrationBranch,
  recordRepoIntegrationBranch,
  recordLeadsOwnStart,
  takePlanNotes,
  unitSkippedFields,
} from "./aidlc-unit.ts";
import {
  approvedOverUnfinishedReview,
  approvedUnitChanges,
  constructionCheckpointKind,
  loadConstructionEvidence,
  resolveConstructionCheckpoint,
  unfinishedReviewsNotice,
  unitReceiptsRequired,
} from "./aidlc-construction-checkpoints.ts";

// All valid checkbox states (lib.ts adds [?] awaiting-approval and [R] revising)
const VALID_CHECKBOX_STATES: CheckboxState[] = [
  "pending",
  "in-progress",
  "awaiting-approval",
  "revising",
  "completed",
  "skipped",
];

function isCheckboxState(s: string): s is CheckboxState {
  return (VALID_CHECKBOX_STATES as readonly string[]).includes(s);
}

// Top-level dirs the artifact guard treats as "not source code" - the whole
// `aidlc/` workspace tree holds the per-intent records + planning artifacts +
// memory + codekb, the harness dirs hold the framework, .git is VCS. (On v2 the
// flat `aidlc-docs/` root is gone - every record lives under aidlc/spaces/...,
// so skipping `aidlc` skips all planning docs.) Used by workspaceHasSourceFile
// (the top-level dir skip) and isNonDocPath (the git first-segment skip).
// Declared at module top (not beside verifyStageArtifacts) because the command
// dispatch runs at top level: a const declared lower in the file would be in
// its temporal dead zone when an approve/advance dispatch calls the guard.
const HARNESS_DOC_DIRS = new Set([
  "aidlc",
  ".claude",
  ".kiro",
  ".codex",
  ".opencode",
  ".aidlc",
  ".cursor",
  ".git",
]);

// The review lines sayEditedReview has said in this command, so the second of
// gate-start's two admissions does not say them again. At module top for the
// same reason as HARNESS_DOC_DIRS.
const saidAtGate = new Set<string>();

// Where the source-work check looks for checkouts the project root's git does
// not track (nestedCheckouts): how many levels below each untracked or ignored
// folder, and how many directory entries it reads in all. At module top for
// the same reason as HARNESS_DOC_DIRS.
const NESTED_CHECKOUT_DEPTH = 3;
const NESTED_CHECKOUT_ENTRY_BUDGET = 5000;

// The outcomes the source-work check records (SOURCE_WORK_NOT_FOUND) when it
// finds no new code: the agent's own first report was refused, the approval
// question went to the person, or Guard Policy off let the work carry on.
const SOURCE_WORK_TOLD_AGENT = "told the agent";
const SOURCE_WORK_TO_PERSON = "put to the person";
const SOURCE_WORK_STOOD_ASIDE = "stood aside";

// What this command's source-work check found, for the rows it writes: where
// the code was when the project root did not have it, or that none was found
// and where AI-DLC looked. Null when the root had it or the stage writes no code.
let sourceWorkNote: string | null = null;

// KNOWN_CODEKB_STAGES now lives in aidlc-lib.ts (imported above) beside the
// shared produces-artifact matchers, so the review-freeze hook and this tool
// agree on which stages use the codekb layout. Imports are hoisted, so the
// TDZ concern that once kept a local copy here does not apply.

// --- Audit emission helper ---
// Uses the throw-on-error appendAuditEntry (not handleAppend which writes JSON to stdout).
// Caller wraps in try/catch; a thrown exception is the signal that audit failed and
// the state write should not proceed.
//
// Lock-aware: when the caller is mid-transaction inside a withAuditLock (the
// C2b lost-update wrapping — every RMW handler below holds the lock across
// read→decide→emit→write), this process already owns the OS lock. Routing
// through appendAuditEntry (which calls the NON-reentrant acquireAuditLock)
// would self-deadlock and burn the 5s retry budget before throwing, so detect
// the held lock and use the unlocked append variant instead — exactly how
// handleFork/handleMerge emit (appendAuditEntryUnlocked) and how emitError
// branches in aidlc-lib.ts. Outside a held lock (no current caller, but kept
// safe for any future bare-emit site) it takes its own lock as before.
//
// A gate presented or answered also spends the words each chat's person typed
// before it (clearGateWords in aidlc-lib.ts), under the same held lock the
// human-turn hook records them under.
function emitAudit(
  projectDir: string,
  eventType: string,
  fields: Record<string, string>
): string {
  const timestamp = holdsAuditLock(projectDir)
    ? appendAuditEntryUnlocked(eventType, fields, projectDir).timestamp
    : appendAuditEntry(eventType, fields, projectDir).timestamp;
  if (GATE_WORDS_SPENT_BY.has(eventType)) clearGateWords(projectDir);
  return timestamp;
}

// The person's own words at a gate they answered, kept whole by the human-turn
// hook, and the message that holds them; the agent read them and reported the
// choice, and the receipt carries both. Without `message`, every reply of theirs
// the decision stands on (personsGateReply); with it, the one message the agent
// named, proved by the caller.
const PERSONS_WORDS_FIELD = "Person Reply";
// The same field the log tool pairs with their words on a decision row.
const PERSONS_MESSAGE_FIELD = "Message Id";
// Every message the window's words come from, oldest first, when there are several (windowMessageIds).
const PERSONS_MESSAGES_FIELD = "Message Ids";
// `no` on a `mode: subagent` stage's gate rows when the record holds no row of its lead agent (leadAgentFields).
const LEAD_AGENT_ON_RECORD_FIELD = "Lead Agent On Record";
function personsWordsFields(pd: string, slug: string, message?: string): Record<string, string> {
  try {
    if (message !== undefined) {
      const named = readMessage(pd, message);
      const words = named?.words ? personsWordsText(named.words) : "";
      return {
        ...(!isNonAnswer(words) ? { [PERSONS_WORDS_FIELD]: words } : {}),
        [PERSONS_MESSAGE_FIELD]: message,
      };
    }
    const reply = personsGateReply(pd, resolveInvokingSessionId(pd), slug);
    return {
      ...(reply.words ? { [PERSONS_WORDS_FIELD]: reply.words } : {}),
      ...(reply.messageId ? { [PERSONS_MESSAGE_FIELD]: reply.messageId } : {}),
      ...windowMessageIds(reply),
    };
  } catch {
    return {};
  }
}

// A later stage approved with the first one's question stands on the words of
// that approval: the covering row's own words and message, copied.
function approvedTogetherWordsFields(row: AuditShardEvent): Record<string, string> {
  const words = auditBlockField(row.block, PERSONS_WORDS_FIELD);
  const id = auditBlockField(row.block, PERSONS_MESSAGE_FIELD);
  const ids = auditBlockField(row.block, PERSONS_MESSAGES_FIELD);
  return {
    ...(words ? { [PERSONS_WORDS_FIELD]: words } : {}), ...(id ? { [PERSONS_MESSAGE_FIELD]: id } : {}),
    ...(ids ? { [PERSONS_MESSAGES_FIELD]: ids } : {}),
  };
}

// Per-stage token/cost rollup fields for STAGE_COMPLETED / WORKFLOW_COMPLETED.
// Wraps aidlc-usage's ledger-read helper (a ledger read only: NO transcript
// I/O) in a try/catch so any failure returns {} (no fields). Usage must NEVER
// block, delay, or break a completion event, so the caller computes this into a
// const ABOVE the withAuditLock(...) call and only merges the resulting strings
// into the emit `fields`. "Before emitAudit" is NOT far enough - emitAudit runs
// UNDER the held lock (see emitAudit above), so a ledger read there would still
// happen inside the lock; computing it before the lock opens keeps the
// completion path lock-clean. When no ledger exists (Kiro/Codex/opencode, or a
// Claude session that never folded) this returns {} and the completion event is
// unchanged.
function stageRollupFields(pd: string, stageSlug: string): Record<string, string> {
  try {
    return stageUsageAuditFields(pd, stageSlug);
  } catch {
    return {};
  }
}

function workflowRollupFields(pd: string): Record<string, string> {
  try {
    return workflowUsageAuditFields(pd);
  } catch {
    return {};
  }
}

function auditField(block: string, fieldName: string): string | null {
  const prefix = `**${fieldName}**:`;
  for (const line of block.split("\n")) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return null;
}

function hasStageAuditEvent(
  projectDir: string,
  eventType: string,
  stageSlug: string
): boolean {
  // Read across every per-clone audit shard (one in the common single-clone /
  // flat-legacy case; the glob-merge matters only when concurrent clones append
  // to the same intent). readAllAuditShards returns "" when no shard exists.
  const audit = readAllAuditShards(projectDir);
  if (audit.length === 0) return false;
  const workflowStarts = findAllEvents(audit, "WORKFLOW_STARTED");
  const since = workflowStarts.length > 0
    ? workflowStarts[workflowStarts.length - 1].timestamp
    : "";
  return findAllEvents(audit, eventType).some((ev) => {
    if (since && ev.timestamp < since) return false;
    // Rows committed by a `--single` stage-runner run carry a synthetic
    // `Workflow: single-stage:<slug>` id and belong to no main workflow —
    // they must never satisfy a main-workflow dedup check (a single run's
    // STAGE_COMPLETED would otherwise suppress the main workflow's own
    // emission for the same slug). Main-workflow rows carry no Workflow field.
    if (auditField(ev.block, "Workflow")?.startsWith("single-stage:")) {
      return false;
    }
    return auditField(ev.block, "Stage") === stageSlug;
  });
}

function hasTeamAttemptStageAuditEvent(
  projectDir: string,
  eventType: string,
  stageSlug: string,
): boolean {
  const rows = readAuditShardEvents(projectDir).sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
    if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
    return a.pos - b.pos;
  });
  let floor = -1;
  for (let i = 0; i < rows.length; i++) {
    if (
      rows[i].event !== "WORKFLOW_STARTED" &&
      rows[i].event !== "STAGE_JUMPED"
    ) {
      continue;
    }
    floor = i;
    if (
      rows.some(
        (row) =>
          row.timestamp === rows[i].timestamp &&
          row.shard !== rows[i].shard,
      )
    ) {
      while (
        floor + 1 < rows.length &&
        rows[floor + 1].timestamp === rows[i].timestamp
      ) {
        floor++;
      }
    }
  }
  return rows.slice(floor + 1).some(
    (row) =>
      row.event === eventType &&
      auditBlockField(row.block, "Stage") === stageSlug &&
      !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:"),
  );
}

interface OrderedAuditEvent {
  event: string;
  block: string;
  timestamp: string;
  position: number;
}

// Audit rows are sharded by clone, so readAllAuditShards() concatenation order
// is not chronological. Build one ordered main-workflow stream for attempt-
// scoped recovery checks.
function orderedMainWorkflowAudit(projectDir: string): OrderedAuditEvent[] {
  const audit = readAllAuditShards(projectDir);
  if (audit.length === 0) return [];
  const events = audit
    .replace(/\r\n/g, "\n")
    .split(/\n---\n/)
    .map((block, position): OrderedAuditEvent | null => {
      const event = auditField(block, "Event");
      if (!event) return null;
      if (auditField(block, "Workflow")?.startsWith("single-stage:")) return null;
      return {
        event,
        block,
        timestamp: auditField(block, "Timestamp") ?? "",
        position,
      };
    })
    .filter((event): event is OrderedAuditEvent => event !== null)
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      return a.position - b.position;
    });
  const workflowStart = events.findLastIndex(
    (event) => event.event === "WORKFLOW_STARTED",
  );
  return workflowStart === -1 ? events : events.slice(workflowStart);
}

// Return the audit rows emitted after this stage's skip in its CURRENT attempt.
// A later STAGE_STARTED for the same slug starts a fresh attempt and invalidates
// all prior skip dedup evidence. This lets a backward jump skip the stage again
// while still recovering an interrupted [S] transition without duplicate rows.
function currentRoutedSkipAuditTail(
  projectDir: string,
  stageSlug: string,
): OrderedAuditEvent[] | null {
  const events = orderedMainWorkflowAudit(projectDir);
  let latestBoundary = -1;
  let latestBoundaryWasSkip = false;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (auditField(event.block, "Stage") !== stageSlug) continue;
    if (event.event === "STAGE_STARTED") {
      latestBoundary = i;
      latestBoundaryWasSkip = false;
    } else if (event.event === "STAGE_SKIPPED") {
      latestBoundary = i;
      latestBoundaryWasSkip = true;
    }
  }
  return latestBoundaryWasSkip ? events.slice(latestBoundary + 1) : null;
}

function auditTailHasFields(
  events: OrderedAuditEvent[],
  eventType: string,
  fields: Record<string, string>,
): boolean {
  return events.some(
    (event) =>
      event.event === eventType &&
      Object.entries(fields).every(
        ([field, value]) => auditField(event.block, field) === value,
      ),
  );
}

// producesArtifactFile / producesArtifactUnit / freshReviewReceipts moved to
// aidlc-lib.ts: the review-freeze PreToolUse hook shares the SAME scan so its
// write-freeze window and this tool's completion precondition can never
// diverge (a divergence would block writes the engine accepts, or miss writes
// the engine refuses). Imported above.

// The gate-revision backstop predicate (the reconciliation half of the
// forwarding-reliability gap). TRUE when the human demonstrably revised the
// stage's artifact at an OPEN gate but no `reject` verb was ever recorded, so
// `approve` should backfill the missing GATE_REJECTED + STAGE_REVISING pair
// rather than silently under-record the revision (leaving Revision Count 0 and
// no audit pair for a revision the user actually saw happen).
//
// Chronological interleave of seven event types across every shard (Timestamp,
// then buffer position as the tiebreak): the SAME sort idiom humanActedSinceGate
// uses (aidlc-lib.ts). readAllAuditShards concatenates per-clone shards in
// FILENAME order, which is NOT time order, so a raw-position scan could misrank
// an older event living in a lexically-later shard. findAllEvents is NOT usable
// here: it filters ONE event type per call, and this predicate needs one
// interleaved ordering across all seven to reason about "after the gate opened".
//
// The four conjuncts, all required:
//   1. an anchor exists: the LAST ORGANIC (non-Recovered) STAGE_AWAITING_APPROVAL
//      for this slug, or, when the stage was (re)started after it / it never
//      happened, the LAST STAGE_STARTED for this slug (the current stage run's
//      boundary). Recovered=true gate rows are NEVER the anchor: report
//      synthesizes one right before approve when the conductor skipped
//      gate-start, so its timestamp postdates the human turns and revision
//      writes the predicate needs inside the window, AND
//   2. no GATE_REJECTED for this slug after that anchor (a recorded reject means
//      the verb already ran, nothing to backfill), AND
//   3. at least one HUMAN_TURN after the anchor (the human responded at the
//      gate), AND
//   4. at least one ARTIFACT_CREATED/ARTIFACT_UPDATED to a declared produces file
//      AFTER the FIRST post-anchor HUMAN_TURN and BEFORE the LAST one, with no
//      stage-level REVIEW_COMPLETED for this slug between that write and the
//      LAST turn.
//
// A review recorded after the write and before the person's last turn read the
// changed document before they answered: that edit is the one their approval
// stands on, not a revision nobody recorded. A review recorded only after their
// last turn covers nothing here, so an approval given before a finding it
// raises still meets this backstop. A per-Unit review row clears no write: it
// covers one Unit's document, and the write may be another's. Whether the
// review still covers the current bytes is the approval's own reviewer check
// (freshReviewReceipts), which runs next.
//
// A declared produces file here is never one of the stage's own questions files
// (summaryOwnedReviewInput): a write there notes the person's answers, so a
// stage's question rounds never read as a revision of what the gate shows.
//
// The HUMAN_TURN pivot in conjunct 4 is load-bearing: the reviewer appends its
// `## Review` section to the stage's review_artifact BEFORE the human responds at the
// gate (stage-protocol-reviewer.md §12a), firing an ARTIFACT_UPDATED on a produces file.
// Anchoring the artifact window at the first post-anchor human turn (not the gate
// open) excludes that legitimate pre-response append, so the reviewer's edit is
// never mistaken for a human-driven revision.
//
// The LAST post-anchor HUMAN_TURN closes the window: it is the turn this approval
// reports. A write after it is the conductor carrying out the approval (noting it
// in the stage's decision log, for example), not a revision, so a lone post-gate
// human turn never backfills a rejection the person did not give. Only a write a
// later human turn followed (changes asked for, revised, then approved) counts.
//
// When the anchor is the STAGE_STARTED fallback (no organic gate row for this
// run), one extra conjunct applies: a produces-file write must ALSO exist
// BETWEEN the anchor and the first post-anchor HUMAN_TURN. Without a recorded
// gate-open, "the artifact already existed when the human weighed in" is the
// evidence separating a gate revision from ordinary production: mid-stage
// coaching (human speaks BEFORE any write, conductor then produces) must not
// bump Revision Count. An SAA anchor needs no such guard - production precedes
// gate-open by construction there.
//
// Fail-open everywhere (empty ledger, no anchor, no post-anchor human turn ->
// false): the backstop only ever ADDS a reject it can prove happened; when the
// evidence is absent it does nothing and the normal approve proceeds. Codekb
// stages are covered via producesArtifactFile's codekb arm (their produces live
// under codekb/<repo>/ with no <slug> subdir; the audit-logger hook logs those
// writes). A non-empty intent repo set scopes that evidence to its own repos; an
// empty legacy set retains the any-repo fallback described at the matcher. They
// were previously excluded outright, which - combined with the hook not logging
// codekb paths at all - left a revised-then-approved reverse-engineering gate
// with Revision Count 0 and no GATE_REJECTED row.
function unrecordedRevisionSinceGateOpen(
  pd: string,
  stage: {
    slug: string;
    produces?: string[];
    summary_confirmation?: "required" | "if-present";
    review_artifact?: string;
  }
): boolean {
  const audit = readAllAuditShards(pd);
  if (audit.length === 0) return false; // no ledger -> nothing to reconcile
  const recordedRepos = new Set(intentRepos(pd));
  // The stage's own questions files hold the person's answers, not the output
  // the gate shows: their writes are question rounds, never a revision.
  const shown = {
    slug: stage.slug,
    produces: stage.produces?.filter((name) => !summaryOwnedReviewInput(stage, name)),
  };
  const RELEVANT = new Set([
    "STAGE_AWAITING_APPROVAL",
    "STAGE_STARTED",
    "GATE_REJECTED",
    "HUMAN_TURN",
    "ARTIFACT_CREATED",
    "ARTIFACT_UPDATED",
    "REVIEW_COMPLETED",
  ]);
  const blocks = audit.replace(/\r\n/g, "\n").split(/\n---\n/);
  const events: {
    ts: string;
    pos: number;
    event: string;
    stage: string | null;
    file: string | null;
    unit: string | null;
    recovered: boolean;
  }[] = [];
  const withdrawn = withdrawnTurnPositions(blocks);
  for (let i = 0; i < blocks.length; i++) {
    if (withdrawn.has(i)) continue;
    const ev = auditField(blocks[i], "Event");
    if (!ev || !RELEVANT.has(ev)) continue;
    events.push({
      ts: auditField(blocks[i], "Timestamp") ?? "",
      pos: i,
      event: ev,
      stage: auditField(blocks[i], "Stage"),
      file: auditField(blocks[i], "File"),
      unit: auditField(blocks[i], "Unit"),
      recovered: auditField(blocks[i], "Recovered") === "true",
    });
  }
  events.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    return a.pos - b.pos;
  });
  // 1. Anchor: the LAST ORGANIC gate-open for this slug, else the LAST
  // STAGE_STARTED for it, whichever is later. A Recovered=true gate row is
  // report's own approve-time backfill: it postdates the human turns and the
  // revision this predicate is looking for, so anchoring on it empties the
  // window and produces the false negative on the skip-everything flow (the
  // common shape of the bug). The stage-start fallback bounds the window to
  // the current run when the conductor never opened the gate at all.
  let anchor = -1;
  let anchorIsGateOpen = false;
  for (let i = 0; i < events.length; i++) {
    if (events[i].stage !== stage.slug) continue;
    if (events[i].event === "STAGE_AWAITING_APPROVAL" && !events[i].recovered) {
      anchor = i;
      anchorIsGateOpen = true;
    } else if (events[i].event === "STAGE_STARTED") {
      anchor = i;
      anchorIsGateOpen = false;
    }
  }
  if (anchor === -1) return false;
  // 2 + 3 in one pass after the anchor: any recorded reject for this slug means
  // the verb ran (return false); otherwise capture the FIRST human turn as the
  // artifact-window pivot. For the stage-start fallback anchor, also require a
  // produces write BEFORE that pivot (see the function comment): without a
  // recorded gate-open, an artifact that predates the human's response is the
  // evidence the human was reacting to produced work rather than coaching a
  // stage that had produced nothing yet.
  let firstHuman = -1;
  let lastHuman = -1;
  let wroteBeforeHuman = false;
  for (let i = anchor + 1; i < events.length; i++) {
    const e = events[i];
    if (e.event === "GATE_REJECTED" && e.stage === stage.slug) {
      return false;
    }
    if (e.event === "HUMAN_TURN") {
      if (firstHuman === -1) firstHuman = i;
      lastHuman = i;
    } else if (
      firstHuman === -1 &&
      (e.event === "ARTIFACT_CREATED" || e.event === "ARTIFACT_UPDATED") &&
      e.file !== null &&
      producesArtifactFile(shown, e.file, recordedRepos)
    ) {
      wroteBeforeHuman = true;
    }
  }
  if (firstHuman === -1) return false;
  if (!anchorIsGateOpen && !wroteBeforeHuman) return false;
  // 4. A produces-file artifact write after the first post-anchor human turn
  // and before the last one (the approving turn), that no stage-level review of
  // this stage recorded before that turn read (see the function comment).
  let unreviewedWrite = false;
  for (let i = firstHuman + 1; i < lastHuman; i++) {
    const e = events[i];
    if (e.event === "REVIEW_COMPLETED" && e.stage === stage.slug && !e.unit) {
      unreviewedWrite = false;
    } else if (
      (e.event === "ARTIFACT_CREATED" || e.event === "ARTIFACT_UPDATED") &&
      e.file !== null &&
      producesArtifactFile(shown, e.file, recordedRepos)
    ) {
      unreviewedWrite = true;
    }
  }
  return unreviewedWrite;
}

// --- Slug + small helpers (used by fork/merge handlers below; declared
// before main() so they're initialised before dispatch fires) ---

const SLUG_RE = /^[a-z][a-z0-9-]*$/;

function validateSlug(slug: string | undefined): string {
  if (!slug) errorWithSlug("(missing)", `Missing --slug <slug>`);
  if (!SLUG_RE.test(slug)) {
    errorWithSlug(slug, `Invalid --slug: "${slug}". Must be kebab-case (lowercase letter then [a-z0-9-]).`);
  }
  return slug;
}

function errorWithSlug(slug: string, msg: string): never {
  error(`[slug=${slug}] ${msg}`);
}

function sha256(buf: string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--") && i + 1 < args.length) {
      flags[a.slice(2)] = args[i + 1];
      i++;
    }
  }
  return flags;
}

// --- CLI entry point ---

// The engine's in-process guard preflight runs the same admission checks as a
// question, not a transition; while it runs, Change Control observes and leaves
// the ledger and stdout alone (see observeAcceptedChanges). Declared at module
// top for the same temporal-dead-zone reason as HARNESS_DOC_DIRS.
let changeControlPreflight = false;

let projectDir: string | undefined;

// Active per-intent lock context for the in-transaction error path. handleFork/
// handleMerge resolve their intent and hold a PER-INTENT audit lock across the
// whole transaction (withAuditLock(pd, fn, resolvedIntent, space)). When an
// errorWithSlug fires mid-transaction it routes through error() -> emitError,
// whose holdsAuditLock probe must key the SAME per-intent bucket the caller
// holds — a bare holdsAuditLock(pd) keys the __workspace__ sentinel, returns
// false mid per-intent transaction, and takes emitError's 5s blocking-acquire
// branch writing ERROR_LOGGED to the wrong bucket. These mirror the resolved
// intent+space into error() so emitError keys lock==write. Set immediately
// before the lock, cleared after; on the happy path no error fires and they are
// harmless. All OTHER handlers lock the sentinel bucket and leave these unset
// (undefined), so error() keys the sentinel for them — correct.
let lockIntent: string | undefined;
let lockSpace: string | undefined;
let stateSessionOverride: string | undefined;

// Where this command's lines go: the process's own streams when the state tool
// runs as a command, or the buffers of a state command run inside a report's
// process (runStateCommand), which hands them back as a child's output.
// Every print of this file goes through printLine, printErrorLine, writeOut and
// writeErr, so no line can pass a call's buffer and land on the report's stdout.
let commandOutput: { stdout: string[]; stderr: string[] } | null = null;

// A guard refused. Carries the typed refusal so main() can render it as the
// guard-recovery ask, and so the router, calling the same admission function
// in-process, gets the same refusal without a rendering step in between.
class StateGuardRefusalError extends Error {
  constructor(
    readonly refusal: GuardRefusal,
    readonly attempt: GuardAttemptState,
    readonly resourceFingerprints: string[],
  ) {
    super(refusal.userMessage);
  }
}

// Every other refusal this tool makes. error() throws it instead of exiting on
// the spot, so the admission functions the router shares with the handlers are
// ordinary functions: a structural refusal unwinds to main() for the CLI, and
// the router treats it as "cannot decide" and fails open to the real command.
class StateCommandError extends Error {}

// The audit transaction could not start or its append already failed. Report
// the original refusal without waiting again on the same unavailable audit.
class StateAuditUnavailableError extends StateCommandError {}

// A decision refused because the person has not made it, made another one, or
// made it with a flag beside it that the command cannot take (approvalFindingsField).
// The message is the agent's next step, not news for the person, so the error
// JSON marks it and the router hands it to the agent: with the question still
// open, or, when the person's own choice is on record, to record that choice,
// or, for a change request with no words yet, to ask for them and end the turn.
class DecisionNotMadeError extends StateCommandError {
  constructor(msg: string, readonly guidance: "question-open" | "person-decided" | "ask-what-changes") {
    super(msg);
  }
}

function refuseForAgent(msg: string, options: { personDecided?: boolean; asksWhatChanges?: boolean } = {}): never {
  throw new DecisionNotMadeError(
    msg,
    options.asksWhatChanges === true ? "ask-what-changes" : options.personDecided === true ? "person-decided" : "question-open",
  );
}

// A team's blocking check refusing the stage gate the engine settles itself:
// the step is the agent's (ask the person Fix or Override, as at a Unit's
// checkpoint, whose refusal reaches the agent through the checkpoint's verify),
// so the router hands it to the agent instead of showing it as an error.
class BlockingCheckStepError extends StateCommandError {}

function assertWorkflowNotArchived(content: string, operation: string): void {
  if (getField(content, "Status") !== "Archived") return;
  error(
    `Workflow is Archived, so ${operation} is refused. Bring it back first with ` +
      `\`${entrySkillInvocation()} intent unarchive <name>\`.`,
  );
}

// A serial verb refused by a live wave must leave the audit unchanged too.
// Unwind the transaction lock before reporting this error without ERROR_LOGGED.
class UnitWaveRouteRefusalError extends StateCommandError {}

export function main(argv: string[]): void {
  // A turn Claude Code started itself is settled before this command reads a turn.
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  const args = [...argv];

  // Extract --project-dir flag
  const pdIdx = args.indexOf("--project-dir");
  if (pdIdx !== -1 && pdIdx + 1 < args.length) {
    projectDir = args[pdIdx + 1];
    args.splice(pdIdx, 2);
  }
  stateSessionOverride =
    resolveWorkflowSelection(resolveProjectDir(projectDir)).sessionId ?? undefined;

  const subcommand = args[0];
  // A state change the engine runs for its step keeps the notes on the files
  // its walks read; the same command from anywhere else keeps none.
  if (process.env.AIDLC_STATE_TRANSITION_OWNER === `orchestrate:${process.ppid}`) keepSourceNotes();

  // Lifecycle transitions and generic state writes are engine-owned, and this
  // is the one place that rule is enforced: whatever spelling ran the verb, it
  // arrives here, so no hook reads the command for it. The orchestrator binds
  // its child marker to its own PID; this process accepts it only when it names
  // the actual parent. A copied static token cannot bypass report's stage
  // pinning, evidence checks, and idempotency.
  if (
    subcommand &&
    ENGINE_OWNED_STATE_TRANSITIONS.has(subcommand) &&
    process.env.AIDLC_STATE_TRANSITION_OWNER !== `orchestrate:${process.ppid}` &&
    !(
      subcommand === "fold-unit-merge" &&
      process.env.AIDLC_STATE_TRANSITION_OWNER === `unit-merge:${process.ppid}`
    ) &&
    // A forward jump that moves one Unit on skips that Unit's steps (#1411).
    !(
      subcommand === "skip" && args.includes("--unit") &&
      process.env.AIDLC_STATE_TRANSITION_OWNER === `jump:${process.ppid}`
    ) &&
    process.env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS !== "1"
  ) {
    const pd = resolveProjectDir(projectDir);
    let gate: ReturnType<typeof decideFence> | null = null;
    try {
      const stateContent = readStateFile(pd);
      gate = decideFence(pd, "state-transition", { stateContent });
    } catch {
      // Unreadable state or policy cannot lower the ownership fence.
    }
    if (gate?.decision === "stand-aside") {
      if (guardStandAsideSpeaks(gate)) {
        writeErr(
          guardStoodAsideLine("state-transition", gate.source, `aidlc-state.ts ${subcommand}`) + "\n",
        );
      }
      recordGuardStoodAside(pd, {
        fence: "state-transition",
        authority: gate.authority,
        tool: "aidlc-state.ts",
        details: `aidlc-state.ts ${subcommand}`,
      });
    } else {
      exitWithError(
        `Stage status cannot be changed with aidlc-state.ts ${subcommand} because that bypasses ` +
          "the workflow's completion and approval checks. " +
          // #1593: one step written out in full, the engine's own (its report,
          // a pause, a stage skip, or next), so nothing is left to fill in.
          ownedTransitionStep(pd, subcommand, args.slice(1)) +
          // The way out is named here, so the human is not told to go and find it.
          fenceSwitchSentence(pd, "state-transition"),
      );
    }
  }

  try {
    runCommand(subcommand, args);
  } catch (e) {
    const refusal = refusalOf(e);
    if ("plain" in refusal) {
      printErrorLine(refusal.plain);
      process.exit(1);
    }
    exitWithError(refusal.logged);
  }
}

function printLine(value: string | number | undefined): void {
  if (commandOutput === null) console.log(value);
  else commandOutput.stdout.push(`${value}\n`);
}

function printErrorLine(value: string): void {
  if (commandOutput === null) console.error(value);
  else commandOutput.stderr.push(`${value}\n`);
}

function writeOut(text: string): void {
  if (commandOutput === null) process.stdout.write(text);
  else commandOutput.stdout.push(text);
}

function writeErr(text: string): void {
  if (commandOutput === null) process.stderr.write(text);
  else commandOutput.stderr.push(text);
}

// A state command run inside a report's process instead of as a child
// (spawnState in aidlc-orchestrate.ts): gate-start and approve, the state
// changes of the late gates of a build, in the reports their settle starts
// (runGateStateChange). It runs the command main runs,
// from the same words, and hands back what a child would have printed and the
// code it would have exited with. The owner check is main's: this is reached
// only from the engine's own code in the same process, never through a command
// line, a flag or the dispatcher. No caller holds this file's command values
// across the call (the router's in-process preflight sets and clears
// changeControlPreflight itself), so each call starts them as main does and
// leaves them as a new process has them.
export function runStateCommand(argv: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const args = [...argv];
  const subcommand = args[0];
  if (subcommand !== "gate-start" && subcommand !== "approve") {
    throw new Error(`runStateCommand runs gate-start and approve, not ${subcommand}`);
  }
  if (commandOutput !== null || changeControlPreflight) {
    throw new Error("runStateCommand cannot run inside another state command");
  }
  // The child's own words (aidlcEngineCommand), which its ERROR_LOGGED row and
  // the record of who wrote the state read from its process.argv.
  const childArgv = isCompiledExecutable()
    ? [process.argv[1] ?? "", "engine", "state", ...args]
    : [fileURLToPath(import.meta.url), ...args];
  const output = { stdout: [] as string[], stderr: [] as string[] };
  let exitCode = 0;
  commandOutput = output;
  setRunningStateCommandArgv(childArgv);
  try {
    let started = false;
    try {
      settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(args)));
      const pdIdx = args.indexOf("--project-dir");
      if (pdIdx !== -1 && pdIdx + 1 < args.length) {
        projectDir = args[pdIdx + 1];
        args.splice(pdIdx, 2);
      }
      stateSessionOverride = resolveWorkflowSelection(resolveProjectDir(projectDir)).sessionId ?? undefined;
      sourceWorkNote = null;
      saidAtGate.clear();
      started = true;
      withWorkspaceSourceStateCache(() => runCommand(subcommand, args), true);
    } catch (e) {
      exitCode = 1;
      // A fault before the command starts ends a child with no row.
      if (!started) {
        printErrorLine(JSON.stringify({ error: errorMessage(e) }));
      } else {
        const refusal = refusalOf(e);
        printErrorLine("plain" in refusal
          ? refusal.plain
          : errorLoggedLine(
            resolveProjectDir(projectDir), "aidlc-state", `aidlc-state ${childArgv.slice(1).join(" ")}`.trim(),
            refusal.logged, lockIntent, lockSpace,
          ));
      }
    }
  } finally {
    commandOutput = null;
    setRunningStateCommandArgv(null);
    projectDir = undefined;
    stateSessionOverride = undefined;
    sourceWorkNote = null;
    lockIntent = undefined;
    lockSpace = undefined;
    saidAtGate.clear();
  }
  return { exitCode, stdout: output.stdout.join(""), stderr: output.stderr.join("") };
}

// Inside a state command run in a report's process, a look at the source after
// the gate's checks or inside its lock is a new one, as in a child, which keeps
// none. On the command line nothing is kept, so this is the call itself.
function lookAgainInCall<T>(fn: () => T): T {
  return commandOutput === null ? fn() : withWorkspaceSourceStateCache(fn, true);
}

// The command itself, once its words are read and its owner checked: the same
// for the command line (main) and for the engine's own call (runStateCommand).
function runCommand(subcommand: string | undefined, args: string[]): void {
  const archivedProtectedCommands = new Set([
    "set",
    "set-skeleton-stance",
    "set-construction-iteration",
    "set-construction-checkpoints",
    "set-construction-execution",
    "set-construction-verification-command",
    "set-unit-ownership",
    "set-unit-gate-rhythm",
    "refresh-unit-progress",
    "sync-unit-scope-stage",
    "fold-unit-merge",
    "checkbox",
    "advance",
    "finalize",
    "complete-workflow",
    "gate-start",
    "approve",
    "reject",
    "revise",
    "skip",
    "resume",
    "acknowledge-compaction",
    "reuse-artifact",
    "unit",
    "park",
    "unpark",
  ]);
  // An isolated run's reuse with no work selected has no workflow that
  // could be archived.
  const isolatedWithoutWork = subcommand === "reuse-artifact" && args.includes("--single") &&
    !existsSync(stateFilePath(resolveProjectDir(projectDir)));
  if (subcommand && archivedProtectedCommands.has(subcommand) && !isolatedWithoutWork) {
    assertWorkflowNotArchived(
      readStateFile(resolveProjectDir(projectDir)),
      `aidlc-state.ts ${subcommand}`,
    );
  }
  // A Construction setting the chat changes is its step on the work.
  if (subcommand?.startsWith("set-construction-")) chatTookStepHere(resolveProjectDir(projectDir));
  switch (subcommand) {
    case "get":
      handleGet(args.slice(1));
      break;
    case "set":
      handleSet(args.slice(1));
      break;
    case "set-skeleton-stance":
      handleSetSkeletonStance(args.slice(1));
      break;
    case "set-construction-iteration":
      handleSetConstructionIteration(args.slice(1));
      break;
    case "set-construction-checkpoints":
      handleSetConstructionPolicy("Construction Checkpoints", args.slice(1));
      break;
    case "set-construction-execution":
      handleSetConstructionPolicy("Construction Execution", args.slice(1));
      break;
    case "set-construction-verification-command":
      handleSetConstructionVerificationCommand(args.slice(1));
      break;
    case "set-unit-ownership":
      handleSetUnitOwnership(args.slice(1));
      break;
    case "set-unit-gate-rhythm":
      handleSetUnitGateRhythm(args.slice(1));
      break;
    case "refresh-unit-progress":
      handleRefreshUnitProgress(args.slice(1));
      break;
    case "sync-unit-scope-stage":
      handleSyncUnitScopeStage(args.slice(1));
      break;
    case "fold-unit-merge":
      handleFoldUnitMerge(args.slice(1));
      break;
    case "checkbox":
      handleCheckbox(args.slice(1));
      break;
    case "count":
      handleCount(args.slice(1));
      break;
    case "advance":
      handleAdvance(args.slice(1));
      break;
    case "finalize":
      handleFinalize(args.slice(1));
      break;
    case "complete-workflow":
      handleCompleteWorkflow(args.slice(1));
      break;
    case "gate-start":
      handleGateStart(args.slice(1));
      break;
    case "completion-checks":
      handleCompletionChecks(args.slice(1));
      break;
    case "checkpoint-checks":
      handleCheckpointChecks(args.slice(1));
      break;
    case "approve":
      handleApprove(args.slice(1));
      break;
    case "reject":
      handleReject(args.slice(1));
      break;
    case "revise":
      handleRevise(args.slice(1));
      break;
    case "skip":
      handleSkip(args.slice(1));
      break;
    case "resume":
      handleResume(args.slice(1));
      break;
    case "acknowledge-compaction":
      handleAcknowledgeCompaction(args.slice(1));
      break;
    case "reuse-artifact":
      handleReuseArtifact(args.slice(1));
      break;
    case "lookup":
      handleLookup(args.slice(1));
      break;
    case "practices-event":
      handlePracticesEvent(args.slice(1));
      break;
    case "practices-promote":
      handlePracticesPromote(args.slice(1));
      break;
    case "practices-branch":
      handlePracticesBranch(args.slice(1));
      break;
    case "fork":
      handleFork(args.slice(1));
      break;
    case "merge":
      handleMerge(args.slice(1));
      break;
    case "unit":
      handleUnit(args.slice(1));
      break;
    case "park":
      handlePark(args.slice(1));
      break;
    case "unpark":
      handleUnpark(args.slice(1));
      break;
    default:
      error(
        `Unknown subcommand: ${subcommand}. Valid: get, set, set-skeleton-stance, set-construction-iteration, set-construction-checkpoints, set-construction-execution, set-construction-verification-command, set-unit-ownership, set-unit-gate-rhythm, refresh-unit-progress, sync-unit-scope-stage, fold-unit-merge, checkbox, count, advance, finalize, complete-workflow, gate-start, completion-checks, checkpoint-checks, approve, reject, revise, skip, resume, acknowledge-compaction, reuse-artifact, lookup, practices-event, practices-promote, practices-branch, fork, merge, unit, park, unpark`
      );
  }
}

// What a refused command says: a line printed with no row (a wave refusal, an
// audit that cannot be reached), or the message its ERROR_LOGGED row and line
// carry. One mapping for both ways a command runs.
function refusalOf(e: unknown): { plain: string } | { logged: EmitErrorMessage } {
  if (e instanceof UnitWaveRouteRefusalError || e instanceof StateAuditUnavailableError) {
    return { plain: JSON.stringify({ error: e.message }) };
  }
  if (e instanceof StateGuardRefusalError) {
    return {
      logged: guardRefusalOutput(resolveProjectDir(projectDir), e.refusal, e.attempt, e.resourceFingerprints),
    };
  }
  if (e instanceof DecisionNotMadeError) {
    return { logged: { message: e.message, auditMessage: e.message, agentGuidance: e.guidance } };
  }
  if (e instanceof BlockingCheckStepError) {
    return { logged: { message: e.message, auditMessage: e.message, agentGuidance: "blocking-check" } };
  }
  return { logged: errorMessage(e) };
}

// The report each decision verb maps to, and when it is the agent's step;
// reject's is requestChangesReportCommand's. An approval's --user-input is the
// option the person picked (Approve, Accept as-is), as the stage protocol
// records a choice: the call's own when it carried one, else a slot the agent
// fills with the choice it read from their reply, never a label of its own and
// never the reply itself, which the human-turn record already keeps.
const DECISION_REPORTS: Readonly<Record<string, { when: string; args: string[] }>> = {
  approve: { when: "If the person's reply already approved this stage", args: ["--result", "approved"] },
  revise: { when: "If the revision is made", args: ["--result", "revised"] },
  "gate-start": { when: "If this stage's work is done", args: ["--result", "awaiting-approval"] },
};

// The report's own decision arguments a refused call named, kept as given so
// the step records what the person decided (#1593): a finding they accepted
// or rejected, the message they decided in, their reply, a sensor override.
// The state tool's `--feedback` is the report's `--reason`. `--unit` is the
// step's own, and an argument the report does not take (`--recovered`,
// `--person-approves`, `--artifacts`) is left out rather than refused by it.
const CARRIED_VALUE_FLAGS: Readonly<Record<string, string>> = {
  "--user-input": "--user-input", "--reason": "--reason", "--feedback": "--reason", "--message": "--message",
  "--accept-finding": "--accept-finding", "--reject-finding": "--reject-finding",
  "--reopen-finding": "--reopen-finding", "--fix-finding": "--fix-finding",
};
const CARRIED_FLAGS = new Set(["--override-blocking-sensors"]);

function carriedDecisionArgs(rest: readonly string[]): string[] {
  const carried: string[] = [];
  for (let i = 1; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--unit") {
      i++;
    } else if (CARRIED_VALUE_FLAGS[flag] !== undefined && i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
      carried.push(CARRIED_VALUE_FLAGS[flag], rest[++i]);
    } else if (CARRIED_FLAGS.has(flag)) {
      carried.push(flag);
    }
  }
  return carried;
}

// The engine-owned step for a lifecycle verb refused through the state tool
// (#1593): written out in full, rendered as every recovery step is
// (renderEngineInvocation), for the project the refused call named, with the
// decision arguments the call carried. A report comes first where the verb
// records one: for approve and reject, the answer the person's reply already
// gave (a Request Changes as the engine renders it; the one Unit's own
// `--change` step prints what follows it itself); for gate-start and revise,
// the agent's own work (the stage's work done, the revision made); for one
// Unit's skip, the report that skips its step as the person asked. A team
// Unit's report names its gate stage, as the engine records it. Then `next`,
// which is the whole step where no report applies. A pause and a whole-stage
// skip keep their own routes, so a stop or a skip is never turned into
// carrying on. The project selector follows the one rule every printed
// command keeps (projectDirArgument): where cmd.exe could split the path, the
// step says to run from the project's folder instead of printing it.
// Every stage still skipped after a stage in the plan, adjacent or not: the
// gate's own "Approve, and add <stage> next" choice (stage-protocol.md's
// approval gate) adds one of them, and its route is `next --add <slug>`, which
// names the report that records the approval itself. A stage in the state file
// reached through no stage of the graph is left out.
function skippedAfter(pd: string, stage: string): { slug: string; name: string }[] {
  try {
    const lines = parseCheckboxes(readStateFile(pd));
    const at = lines.findIndex((line) => line.slug === stage);
    if (at < 0) return [];
    const added: { slug: string; name: string }[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.state !== "skipped" && !/^SKIP\b/.test(line.suffix)) continue;
      const entry = findStageBySlug(line.slug);
      if (entry) added.push({ slug: line.slug, name: entry.name });
    }
    return added;
  } catch {
    return [];
  }
}

// The step's shell dialect: on Windows the one the conductor's tool runs,
// which the engine cannot know (stock opencode's cmd.exe, PowerShell or Git
// Bash), so a value rides the step only in the double quotes every one of them
// reads alike. When a carried value has no such form (a reason with "!" or
// "%"), the carried values ride a decision file the step names instead
// (aidlc-decision-file.ts, `report --decision-args-file`), whole. Where that file
// cannot be written, such a value rides as the <their words> slot, which the
// agent fills with what the person said, quoted for the shell it runs; a
// finding disposition (`<artifact>#R-NN=<reason>`) keeps its selector and
// slots only the reason.
const STEP_SHELL: "posix" | "windows" = process.platform === "win32" ? "windows" : "posix";
const THEIR_WORDS_SLOT = "<their words>";
const FINDING_FLAGS = new Set(["--accept-finding", "--reject-finding", "--reopen-finding", "--fix-finding"]);
function portableCarried(pd: string, name: readonly string[], carried: readonly string[]): { args: string[]; slotted: boolean } {
  if (STEP_SHELL !== "windows") return { args: [...carried], slotted: false };
  const unportable = (value: string): boolean => quoteCommandArgument(value, "windows", "pasted").startsWith("'");
  const pairs: Array<{ flag: string; value?: string }> = [];
  for (let i = 0; i < carried.length; i++) {
    const flag = carried[i];
    pairs.push(CARRIED_FLAGS.has(flag) || i + 1 >= carried.length ? { flag } : { flag, value: carried[++i] });
  }
  if (!pairs.some((pair) => pair.value !== undefined && unportable(pair.value))) return { args: [...carried], slotted: false };
  const file = decisionFileFor(pd, name, carried);
  if (file !== null) return { args: ["--decision-args-file", file], slotted: false };
  const args: string[] = [];
  for (const { flag, value } of pairs) {
    args.push(flag);
    if (value === undefined) continue;
    if (!unportable(value)) {
      args.push(value);
      continue;
    }
    const selector = FINDING_FLAGS.has(flag) ? /^[^=]*=/.exec(value)?.[0] : undefined;
    args.push(selector === undefined || unportable(`${selector}${THEIR_WORDS_SLOT}`) ? THEIR_WORDS_SLOT : `${selector}${THEIR_WORDS_SLOT}`);
  }
  return { args, slotted: true };
}

function ownedTransitionStep(pd: string, subcommand: string, rest: string[] = []): string {
  // The selector the refused call was given, as this tool parsed it (after a
  // host such as Kiro's Command Prompt rejoined its words).
  const selector = projectDir ? projectDirArgument(projectDir) : "";
  const from = selector === null ? "From the project's folder: " : "";
  // Quoted for the step's shell (STEP_SHELL), as the project selector is.
  const render = (args: string[]): string => renderEngineInvocation(
    { route: "orchestrate", args },
    { harnessDir: harnessDir(), shell: STEP_SHELL },
  );
  const step = (command: string): string => `\`${command}${selector ?? ""}\``;
  const next = `${step(render(["next"]))}: it prints this stage's next step. `;
  if (subcommand === "park") {
    return `${from}If the person asked to stop, run ${step(render(["park", "--person-asked"]))}; if not, run ${next}`;
  }
  const stage = rest[0];
  // A stage graph that cannot be read leaves `next` as the whole step, inside
  // the refusal, rather than a stack trace in its place.
  let isStage = false;
  try {
    isStage = stage !== undefined && SLUG_RE.test(stage) && Boolean(findStageBySlug(stage));
  } catch {
    isStage = false;
  }
  const at = rest.indexOf("--unit");
  const rawUnit = at >= 0 ? rest[at + 1] : undefined;
  let chat = "";
  try {
    chat = resolveInvokingSessionId(pd) ?? "";
  } catch {
    // The file is then this project's, not this chat's.
  }
  // `given` is what the call carried, read for what it named. How it rides a
  // report this step prints (as given, in a decision file, or slotted) is
  // settled per branch (portableCarried), so a step that names no report
  // writes no file.
  const given = carriedDecisionArgs(rest);
  const ride = (args: readonly string[]) => portableCarried(pd, ["decision", stage ?? "", rawUnit ?? "", chat], args);
  const slotNote = (portable: { slotted: boolean }): string =>
    portable.slotted ? `what the person said in place of ${THEIR_WORDS_SLOT}` : "";
  if (subcommand === "skip" && isStage && stage !== undefined) {
    if (at < 0) {
      return `${from}If the person asked to skip this stage, run ${step(render(["next", "--skip", stage]))}; if not, run ${next}`;
    }
    if (rawUnit) {
      // Only the message id rides the skip's report, and an id is portable.
      const message = given.indexOf("--message");
      const skipped = render([
        "report", "--stage", stage, "--unit", rawUnit, "--result", "skipped", "--reason", PERSON_ASKED_SKIP_REASON,
        ...(message >= 0 ? ["--message", given[message + 1]] : []),
      ]);
      return `${from}If the person asked to skip this Unit's step, run ${step(skipped)} first. Then run ${next}`;
    }
  }
  let first: { when: string; command: string; fill?: string; after?: string } | null = null;
  if (subcommand === "reject" && isStage && stage !== undefined) {
    // The report's own Request Changes label is the choice a rejection
    // records, so a carried --user-input never rides beside it.
    const own = given.flatMap((arg, i) => arg === "--user-input" || given[i - 1] === "--user-input" ? [] : [arg]);
    const asGiven = requestChangesReportCommand(pd, stage, rawUnit, own, STEP_SHELL);
    if (asGiven.includes(" --change")) {
      // The one Unit's own step: it prints what follows it, so no `next` is added after it.
      return `${from}If the person's reply already asked for changes to this Unit's step, run ${step(asGiven)} and follow ` +
        `the step it prints; if not, run ${next}`;
    }
    const portable = ride(own);
    const command = requestChangesReportCommand(pd, stage, rawUnit, portable.args, STEP_SHELL);
    const note = slotNote(portable);
    first = { when: "If the person's reply already asked for changes to this stage", command, fill: note && `, with ${note}` };
  } else if (DECISION_REPORTS[subcommand] !== undefined && isStage && stage !== undefined && (at < 0 || rawUnit)) {
    let teamGate: ReturnType<typeof teamUnitGateStatus>;
    try {
      teamGate = rawUnit ? teamUnitGateStatus(pd, readStateFile(pd), stage, rawUnit) : undefined;
    } catch {
      teamGate = undefined;
    }
    const gateStage = teamGate?.resolved === true && rawUnit ? teamGate.gateStage : stage;
    // A gate the engine backfills for the person's own approval (gate-start
    // --recovered --person-approves) is that approval's report.
    const approves = subcommand === "approve" || (subcommand === "gate-start" && rest.includes("--person-approves"));
    const { when, args } = approves ? DECISION_REPORTS.approve : DECISION_REPORTS[subcommand];
    const theirWords = approves && !given.includes("--user-input");
    const userInput = theirWords ? ["--user-input", "<their choice>"] : [];
    const portable = ride(given);
    const note = slotNote(portable);
    // An approval that also adds a skipped stage is the gate's own choice with
    // its own route, never a plain approval report.
    const added = approves && !rawUnit ? skippedAfter(pd, stage) : [];
    // Each added stage is a whole branch of its own after the plain path, so
    // neither the report nor the trailing `next` is read as part of it. Like
    // `next`, each ends with the space the line after the step relies on.
    const addRoutes = added.map((entry) =>
      `If their reply also added ${entry.name}, run ${step(render(["next", "--add", entry.slug]))} instead of both and follow its step, ` +
      "which names the report that records their approval. ").join("");
    first = {
      when,
      command: render(["report", "--stage", gateStage, ...(rawUnit ? ["--unit", rawUnit] : []), ...args, ...userInput, ...portable.args]),
      fill: theirWords
        ? `, with the option their reply picked (Approve or Accept as-is) in place of <their choice>${note && `, and ${note}`}; their words themselves are already on record`
        : note && `, with ${note}`,
      after: addRoutes,
    };
  }
  if (first !== null) {
    // The report first: a person who already answered is not shown the gate
    // again (the report's own checks still prove they replied), and work that
    // is done is recorded before the engine says what follows it.
    return `${from}${first.when}, run ${step(first.command)} first${first.fill ?? ""}. Then run ${next}${first.after ?? ""}`;
  }
  return `${from}Run ${next}`;
}

if (import.meta.main) {
  // Kiro IDE's terminal in Command Prompt, or where Kiro's shell integration
  // did not load: the tool runs itself as a child behind a pointer line
  // (commandPromptReplyTee); in Command Prompt it also notes at exit a reply
  // Kiro dropped and rejoins the quote pair cmd.exe left on the words. Loaded only
  // in Kiro's terminal, so the dispatcher's front gate and the lean projections
  // keep their import graph.
  if (process.env.TERM_PROGRAM === "kiro" && (process.platform === "win32" || process.env.AIDLC_TEST_KIRO_IDE_SETTINGS)) {
    import("./aidlc-kiro-ide-terminal.ts")
      .then(async (m) => {
        if (await m.commandPromptReplyTee()) return;
        m.noteSlowReplyAtExit();
        run(m.rejoinCommandPromptQuotes(process.argv.slice(2)));
      })
      .catch(() => run(process.argv.slice(2)));
  } else {
    run(process.argv.slice(2));
  }
}

function run(args: string[]): void {
  main(args);
}

// --- Subcommand handlers ---

function handleGet(args: string[]): void {
  // --optional reads a field that may be absent, such as Plan, which only a
  // composed plan carries: an absent field prints nothing and exits 0, so the
  // read is not an error and leaves no ERROR_LOGGED row (#2264). Under it any
  // other flag is refused: the dispatcher passes its own flags (--json) on to
  // this command, and one read as part of the field name would find nothing
  // and answer "absent" for a field that is there.
  const usage = "Usage: aidlc-state.ts get [--optional] <field>";
  const optional = args.includes("--optional");
  const fieldWords = args.filter((arg) => arg !== "--optional");
  if (fieldWords.length < 1) error(usage);
  const flag = optional ? fieldWords.find((word) => word.startsWith("--")) : undefined;
  if (flag !== undefined) error(`get --optional takes a field name, not ${flag}. ${usage}`);
  const field = fieldWords.join(" ");
  const pd = resolveProjectDir(projectDir);
  const content = readStateFile(pd);
  const value = getField(content, field);
  if (value === null) {
    if (optional) return;
    // A line this work does not set is an answer, not a failed command, so it
    // leaves no ERROR_LOGGED row (#2264). The exit stays non-zero so a
    // misspelt field name still fails visibly.
    printErrorLine(`"${field}" is not set in this work.`);
    process.exit(1);
  }
  printLine(value);
}

function handleSet(args: string[]): void {
  if (args.length < 1) error("Usage: aidlc-state.ts set <field=value> ...");
  // Validate the entire batch before applying any field changes.
  for (const pair of args) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) error(`Invalid field=value pair: ${pair}`);
    const field = pair.slice(0, eqIdx);
    let setter: string | undefined;
    switch (field) {
      case "Construction Checkpoints":
        setter = "set-construction-checkpoints <enabled|disabled>";
        break;
      case "Construction Execution":
        setter = "set-construction-execution <serial|swarm>";
        break;
      case "Construction Iteration":
        setter = "set-construction-iteration <unit-major|stage-major>";
        break;
      case "Construction Verification Command":
        setter = 'set-construction-verification-command --command-file verification-command.txt';
        break;
    }
    if (setter) error(`${field} cannot be changed with aidlc-state.ts set. Use ${aidlcToolInvocation("state")} ${setter}.`);
  }
  const pd = resolveProjectDir(projectDir);
  // C2b lost-update safety: hold the audit lock across read→decide→write so
  // two concurrent `set`s of different fields can't clobber each other (A reads
  // V1, B reads V1, A writes V2, B writes V1.5 → A's field lost). The +1/-1
  // increment forms are especially exposed — they read-modify a counter.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  for (const pair of args) {
    const eqIdx = pair.indexOf("=");
    const field = pair.slice(0, eqIdx);
    let value = pair.slice(eqIdx + 1);

    // Special values
    if (value === "NOW") {
      value = isoTimestamp();
    } else if (value === "+1") {
      const current = getField(content, field);
      const num = current ? parseInt(current, 10) : 0;
      value = String(num + 1);
    } else if (value === "-1") {
      const current = getField(content, field);
      const num = current ? parseInt(current, 10) : 0;
      value = String(Math.max(0, num - 1));
    }

    content = setField(content, field, value);
  }

  writeStateFile(pd, content);
  printLine(JSON.stringify({ updated: true, fields: args.length }));
  });
}

function handleSetConstructionVerificationCommand(args: string[]): void {
  const fromFile = args.length === 2 && args[0] === "--command-file";
  if (!fromFile && (args.length !== 1 || args[0] === "--command-file")) {
    error('Usage: aidlc-state.ts set-construction-verification-command --command-file <path in the record> (or one positional command argument).');
  }
  const pd = resolveProjectDir(projectDir);
  const command = fromFile
    ? readVerificationCommandFile(pd, args[1])
    : verificationCommandDetails(args[0]);
  withAuditLock(pd, () => {
    const content = readStateFile(pd);
    const updated = setOrInsertField(content, "## Runtime State", VERIFICATION_COMMAND_CHECKPOINT, command.command);
    if (!authorizedVerificationCommand(pd, updated)) {
      error("No current VERIFICATION_COMMAND_RECORDED with matching Command SHA-256 and User Input: Approve authorizes this command. " +
        verificationCommandRecovery(undefined, undefined, undefined, authorizedVerificationCommand(pd, updated, undefined, "elsewhere")?.command));
    }
    writeStateFile(pd, updated);
    // The command sets how each Unit is checked, not which step it is: the plan
    // question, or the build the person approved, stays the open step.
    try {
      keepActiveDirectiveOverSettingWrite(pd, content, updated);
    } catch (e) {
      recordHookDrop(pd, "active-directive", errorMessage(e));
    }
    // A new command checks the Units and batches still to be approved; the
    // ones already approved keep their approval.
    const previous = getField(content, VERIFICATION_COMMAND_CHECKPOINT);
    const notice = previous !== null && previous.trim() !== "" && previous !== command.command
      ? `Using \`${command.label}\` from here on.` : null;
    printLine(JSON.stringify({
      updated: true, command_sha256: command.sha256, command_label: command.label, ...(notice ? { notice } : {}),
    }));
  });
}

function setConstructionPolicyField(content: string, field: string, value: string): string {
  const allowed = field === "Construction Checkpoints"
    ? ["enabled", "disabled"]
    : ["serial", "swarm"];
  if (!allowed.includes(value)) error(`${field} must be one of: ${allowed.join(", ")}.`);
  if (
    field === "Construction Execution" &&
    getField(content, "Construction Checkpoints") !== "enabled"
  ) error("Enable Construction Checkpoints before selecting Construction Execution.");
  if (
    field === "Construction Execution" && value === "swarm" && swarmNeedsStageMajor(content)
  ) error("Select stage-major iteration before choosing swarm execution.");
  return setOrInsertField(content, "## Runtime State", field, value);
}

// These typed setters change runtime preferences, like the existing iteration
// setter; they cannot mutate lifecycle fields or grant autonomy.
function handleSetConstructionPolicy(field: string, given: string[]): void {
  const { values: args, message } = withMessageArg(given);
  if (args.length !== 1) error(`${field} requires exactly one value.`);
  const pd = resolveProjectDir(projectDir);
  withAuditLock(pd, () => {
    const content = readStateFile(pd);
    const updated = setConstructionPolicyField(content, field, args[0]);
    if (updated !== content) {
      const asked = requireHumanConstructionPolicyChange(pd, content, field, args[0], message);
      emitConstructionPolicySet(pd, content, updated, field, args[0], asked);
      if (field === "Construction Execution" && args[0] === "serial") closePreparedBolts(pd, updated);
    }
    writeStateFile(pd, updated);
    keepPlanQuestionOver(pd, content, updated);
    printLine(JSON.stringify({ updated: true, field, value: args[0], ...constructionPolicyNotice(content, updated, field) }));
  });
}

// Built one after another, each Unit is built in the project itself: the Bolts
// a side-by-side build prepared and never landed are closed, their worktrees
// left as they are, so each Unit's checkpoint reads its own build.
function closePreparedBolts(pd: string, state: string): void {
  const view = reviewAttemptWindow(pd, state, findStageBySlug("code-generation")!);
  for (const unit of view.openBoltUnits) {
    const started = view.events.findLast((row) => row.event === "BOLT_STARTED" &&
      (auditBlockField(row.block, "Bolt names") ?? "").split(",").map((name) => name.trim()).includes(unit));
    const slug = started ? auditBlockField(started.block, "Bolt slug") : null;
    if (slug) emitAudit(pd, "BOLT_FAILED", boltAbortedFields(pd, unit, slug, "the Units are built one after another now"));
  }
}

// Asked for while the code plan's question waits, a change to how Construction
// runs leaves that question the open step, so the person's next reply is kept
// as their answer to it.
function keepPlanQuestionOver(pd: string, before: string, after: string): void {
  if (after === before) return;
  try {
    keepPlanApprovalAskOverStateWrite(pd, before, after);
  } catch (e) {
    recordHookDrop(pd, "active-directive", errorMessage(e));
  }
}

// The one line the person hears for a Construction setting they asked for:
// what it is now, what it was, and that it can be switched back (the person
// changed it, so nothing waits on an answer), or that it already was so.
// Construction checkpoints are named with what they do.
function constructionPolicyNotice(before: string, after: string, field: string): { notice?: string } {
  const previous = getField(before, field)?.trim() ?? "";
  const value = getField(after, field)?.trim() ?? "";
  const lines: Record<string, { now: string; was: string; already: string }> = {
    enabled: {
      now: `Construction checkpoints (${CHECKPOINT_GLOSS}) are on for this work now`, was: "they were on",
      already: `Construction checkpoints (${CHECKPOINT_GLOSS}) are already on for this work`,
    },
    disabled: {
      now: `Construction checkpoints (${CHECKPOINT_GLOSS}) are off for this work now`, was: "they were off",
      already: `Construction checkpoints (${CHECKPOINT_GLOSS}) are already off for this work`,
    },
    "unit-major": {
      now: "Construction now builds one Unit at a time", was: "it built one Unit at a time",
      already: "Construction already builds one Unit at a time",
    },
    "stage-major": {
      now: "Construction now goes stage by stage", was: "it went stage by stage",
      already: "Construction already goes stage by stage",
    },
    // Parallel runs only stage by stage (setConstructionPolicyField), so said
    // right after the order's own line, the two read as one change.
    swarm: {
      now: "Construction now builds the Units in parallel, stage by stage", was: "it built the Units in parallel",
      already: "Construction already builds the Units in parallel",
    },
    serial: {
      now: "Construction now builds the Units one after another", was: "it built the Units one after another",
      already: "Construction already builds the Units one after another",
    },
  };
  const line = lines[value];
  if (previous === value) return { notice: line ? `${line.already}.` : `${field} is already ${value}.` };
  if (!line) return { notice: `${field} is now ${value}.` };
  const was = lines[previous];
  return { notice: `${line.now}${was ? ` (${was.was})` : ""}. You can switch back any time.` };
}

// Every applied Construction policy change is in the audit with the value it
// found and the iteration and checkpoint values it leaves in force. The attempt
// floor reads them so switching to unit-major iteration or turning checkpoints
// on keeps the Units already finished: a stage start recorded while stage
// starts were attempt boundaries stays the boundary it was.
function emitConstructionPolicySet(
  pd: string, before: string, after: string, field: string, value: string, asked: PolicyAsk | null = null,
): void {
  const current = (content: string, name: string): string => getField(content, name)?.trim() || "unset";
  emitAudit(pd, "CONSTRUCTION_POLICY_SET", {
    Field: field,
    Value: value,
    "Previous Value": current(before, field),
    "Construction Iteration": current(after, "Construction Iteration"),
    "Construction Checkpoints": current(after, "Construction Checkpoints"),
    ...(asked?.words ? { [PERSONS_WORDS_FIELD]: asked.words } : {}),
    ...(asked ? { [PERSONS_MESSAGE_FIELD]: asked.message } : {}),
  });
}

// The message that asked for a Construction policy change, for its row.
interface PolicyAsk {
  words: string | null;
  message: string;
}

// A setter's own values, and the message the person asked in (--message <id>)
// that makes the change theirs.
function withMessageArg(args: string[]): { values: string[]; message?: string } {
  const at = args.indexOf("--message");
  if (at === -1) return { values: args };
  const message = args[at + 1];
  if (message === undefined || message.startsWith("--")) error("--message needs the id of the person's message.");
  return { values: [...args.slice(0, at), ...args.slice(at + 2)], message };
}

// During Construction a policy change is the person's: they chose it at an
// older policy question (its receipt, read first, so the yes they gave there is
// never refused for having answered that question), or the agent names the
// message they asked for it in (--message, proved). Returns their words and
// message, for the record, or null.
function requireHumanConstructionPolicyChange(
  pd: string, content: string, field: string, value: string, message: string | undefined,
): PolicyAsk | null {
  if (getField(content, "Lifecycle Phase")?.toLowerCase() !== "construction") return null;
  const receipt = constructionPolicyReceipt(pd, content, field, value);
  // With no choice recorded earlier, the message they asked in (settingAskedIn,
  // the one rule for a setting the person asks for); an unattended run never
  // changes it on its own, whatever presence bypass is in force.
  if (receipt === null) {
    const asked = settingAskedIn(pd, field, message, {
      lowers: field === "Construction Checkpoints" && value === "disabled", recovery: constructionPolicyRecovery,
    });
    if ("refusal" in asked) error(asked.refusal);
    return asked.asked;
  }
  if (humanPresenceGuardDisabled()) return null;
  const id = auditBlockField(receipt.block, PERSONS_MESSAGE_FIELD);
  return id === null ? null : { words: auditBlockField(receipt.block, PERSONS_WORDS_FIELD), message: id };
}

// set-skeleton-stance <on|off|scope-dependent>: record the walking-skeleton
// stance the conductor settled (the person's own word for this work, else the
// classify round-trip). The `Skeleton Stance` field is runtime metadata (like
// Revision Count): it is NOT in the base state template, so we use
// setOrInsertField to update-if-present / insert-under-`## Runtime State`-if-absent
// (mirrors aidlc-bolt.ts's Merge-Held pattern for a runtime-only field). No audit
// row: the stance is metadata `aidlc-orchestrate next` and the team steps read
// (the deferred Construction Bolt-1 gate, which Units wait on a walking
// skeleton), not a state-machine transition; it rides no event, exactly like
// `set` itself. The orchestration engine shells out to THIS subcommand rather
// than writing state itself (the engine writes nothing).
function handleSetSkeletonStance(args: string[]): void {
  // Declared inside the handler: `main()` is invoked at module load before a
  // module-level const further down would initialise (TDZ), so the value set
  // lives here, where it is reached only when the subcommand runs.
  const skeletonStanceValues: readonly string[] = SKELETON_STANCES;
  if (args.length < 1) {
    error(
      `Usage: aidlc-state.ts set-skeleton-stance <${skeletonStanceValues.join("|")}>`,
    );
  }
  const stance = args[0];
  if (!skeletonStanceValues.includes(stance)) {
    error(
      `Invalid skeleton stance "${stance}". Valid: ${skeletonStanceValues.join(", ")}.`,
    );
  }
  const pd = resolveProjectDir(projectDir);
  // C2b lost-update safety: read→write under one lock (a concurrent `set` of an
  // unrelated field must not lose this stance write, nor vice versa).
  withAuditLock(pd, () => {
  const content = readStateFile(pd);
  const updated = setOrInsertField(
    content,
    "## Runtime State",
    "Skeleton Stance",
    stance,
  );
  writeStateFile(pd, updated);
  printLine(JSON.stringify({ updated: true, skeleton_stance: stance }));
  });
}

// set-construction-iteration <unit-major|stage-major>: record how the per-unit
// construction stages (design + code-generation) iterate over units.
// `Construction Iteration` is runtime metadata
// (like Skeleton Stance): it is NOT in the base state template, so we use
// setOrInsertField to update-if-present / insert-under-`## Runtime State`-if-absent.
// The field is metadata the next `aidlc-orchestrate next` reads to pick the
// (stage, unit) walk order, not a state-machine transition; a change is recorded
// as CONSTRUCTION_POLICY_SET so finished Units keep their receipts across it.
// The classify round-trip is initiated by the delivery-planning stage prose (or
// set directly by a human); the engine writes nothing itself.
function handleSetConstructionIteration(given: string[]): void {
  const { values: args, message } = withMessageArg(given);
  // Declared inside the handler for the same TDZ reason as skeleton stance:
  // main() runs at module load before a module-level const would initialise.
  const constructionIterationValues = ["unit-major", "stage-major"];
  if (args.length < 1) {
    error(
      `Usage: aidlc-state.ts set-construction-iteration <${constructionIterationValues.join("|")}>`,
    );
  }
  const value = args[0];
  if (!constructionIterationValues.includes(value)) {
    error(
      `Invalid construction iteration "${value}". Valid: ${constructionIterationValues.join(", ")}.`,
    );
  }
  const pd = resolveProjectDir(projectDir);
  // Lost-update safety: read-then-write under one lock, as for the stance write.
  withAuditLock(pd, () => {
  const content = readStateFile(pd);
  if (value !== "unit-major" && isTeamUnitOwnership(content)) {
    error(
      "Construction Iteration cannot leave unit-major while Unit Ownership is team. " +
        "Set unit ownership to solo first.",
    );
  }
  if (
    value === "unit-major" &&
    getField(content, "Construction Checkpoints") === "enabled" &&
    getField(content, "Construction Execution") === "swarm"
  ) {
    error("Select Construction Execution: serial before switching to unit-major iteration.");
  }
  const updated = setOrInsertField(
    content,
    "## Runtime State",
    "Construction Iteration",
    value,
  );
  if (updated !== content) {
    const asked = requireHumanConstructionPolicyChange(pd, content, "Construction Iteration", value, message);
    emitConstructionPolicySet(pd, content, updated, "Construction Iteration", value, asked);
  }
  writeStateFile(pd, updated);
  keepPlanQuestionOver(pd, content, updated);
  printLine(JSON.stringify({
    updated: true, construction_iteration: value, ...constructionPolicyNotice(content, updated, "Construction Iteration"),
  }));
  });
}

function removeUnitProgressSection(content: string): string {
  const range = unitProgressSectionRange(content);
  if (!range) return content;
  return `${content.slice(0, range.start)}${content.slice(range.end)}`;
}

function upsertUnitProgressSection(content: string, section: string): string {
  const normalized = `${section.trimEnd()}\n\n`;
  const range = unitProgressSectionRange(content);
  if (range) {
    return `${content.slice(0, range.start)}${normalized}${content.slice(range.end)}`;
  }
  const currentStatus = /^## Current Status$/m;
  if (currentStatus.test(content)) {
    return content.replace(currentStatus, `${normalized}## Current Status`);
  }
  return `${content.trimEnd()}\n\n${normalized}`;
}

function currentUnitProgressSection(content: string): string {
  const range = unitProgressSectionRange(content);
  if (!range) refuseUnitProgress("State has no Unit Progress section.");
  return content.slice(range.start, range.end).trimEnd();
}

function hasCurrentTeamUnitActivity(
  pd: string,
  content: string,
  counts?: (row: AuditShardEvent) => boolean,
): boolean {
  if (!isTeamUnitOwnership(content)) return false;
  const rows = readAuditShardEvents(pd).sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
    if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
    return a.pos - b.pos;
  });
  // A jump that kept each Unit's work with its team (aidlc-jump.ts records
  // `Unit Work: kept`) starts no new attempt: the teams' claims carry on.
  let floor = -1;
  for (let i = 0; i < rows.length; i++) {
    if (
      rows[i].event === "WORKFLOW_STARTED" ||
      (rows[i].event === "STAGE_JUMPED" && auditBlockField(rows[i].block, "Unit Work") !== "kept")
    ) {
      floor = i;
      if (
        rows.some(
          (row) =>
            row.timestamp === rows[i].timestamp &&
            row.shard !== rows[i].shard,
        )
      ) {
        while (
          floor + 1 < rows.length &&
          rows[floor + 1].timestamp === rows[i].timestamp
        ) {
          floor++;
        }
      }
    }
  }
  let latestOwnership = -1;
  for (let i = floor + 1; i < rows.length; i++) {
    if (rows[i].event === "UNIT_OWNERSHIP_SET") latestOwnership = i;
  }
  let teamMode =
    latestOwnership === -1 ||
    auditBlockField(rows[latestOwnership].block, "Mode") === "team";
  const activityEvents = new Set(
    "UNIT_STARTED,UNIT_PAUSED,UNIT_RESUMED,UNIT_COMPLETED,STAGE_AWAITING_APPROVAL,STAGE_REVISING,GATE_APPROVED,GATE_REJECTED".split(
      ",",
    ),
  );
  const counted = counts ?? ((row: AuditShardEvent) => activityEvents.has(row.event));
  for (let i = Math.max(floor, latestOwnership) + 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.event === "UNIT_OWNERSHIP_SET") {
      teamMode = auditBlockField(row.block, "Mode") === "team";
      continue;
    }
    if (
      teamMode &&
      counted(row) &&
      auditBlockField(row.block, "Unit") !== null
    ) {
      return true;
    }
  }
  return false;
}

function handleSetUnitOwnership(given: string[]): void {
  const { values: passed, message } = withMessageArg(given);
  // `--teammate-took`: the switch a teammate's take of solo work brings
  // (switchSoloToTeams), which records the home in either layout.
  const teammateTook = passed.includes("--teammate-took");
  const args = passed.filter((arg) => arg !== "--teammate-took");
  const values = ["team", "solo"];
  if (args.length < 1) {
    error(`Usage: aidlc-state.ts set-unit-ownership <${values.join("|")}>`);
  }
  const value = args[0];
  if (!values.includes(value)) {
    error(`Invalid unit ownership "${value}". Valid: ${values.join(", ")}.`);
  }
  const pd = resolveProjectDir(projectDir);
  withAuditLock(pd, () => {
    const before = readStateFile(pd);
    let content = before;
    const current = getField(content, "Unit Ownership")?.trim() || "solo";
    if (value !== current && hasCurrentTeamUnitActivity(pd, content)) {
      error(
        "Units of this work are already being built, so they stay with whoever is building them. " +
          `Carry on with \`${entrySkillInvocation()}\`.`,
      );
    }
    if (value === "team") {
      const blocked = buildOutBlockedLine(pd);
      if (blocked !== null) error(`${blocked} Carry on with \`${entrySkillInvocation()}\`.`);
      const resolution = resolveBoltDag(pd);
      if (resolution.state === "none") {
        error(
          'Unit ownership "team" requires a non-empty authoritative unit DAG.',
        );
      }
      if (resolution.state === "malformed") {
        error(
          `Unit ownership "team" requires a valid authoritative unit DAG: ${resolution.reason}: ${resolution.detail}`,
        );
      }
      if (resolution.units.length === 0) {
        error(
          'Unit ownership "team" requires a non-empty authoritative unit DAG.',
        );
      }
    }
    // Each team builds its own Unit start to finish, so the person's pick of
    // teams is their request for one Unit at a time: a stage-by-stage plan
    // switches here by the two setters' own rules and records, after every
    // refusal and before any write.
    const switches: Array<{ from: string; to: string; field: string; value: string; asked: PolicyAsk | null }> = [];
    const switchTo = (field: string, next: string, updated: string): void => {
      const asked = requireHumanConstructionPolicyChange(pd, content, field, next, message);
      switches.push({ from: content, to: updated, field, value: next, asked });
      content = updated;
    };
    if (value === "team" && getField(content, "Construction Iteration")?.trim() !== "unit-major") {
      if (
        getField(content, "Construction Checkpoints") === "enabled" &&
        getField(content, "Construction Execution") === "swarm"
      ) {
        switchTo("Construction Execution", "serial", setConstructionPolicyField(content, "Construction Execution", "serial"));
      }
      switchTo(
        "Construction Iteration",
        "unit-major",
        setOrInsertField(content, "## Runtime State", "Construction Iteration", "unit-major"),
      );
    }
    for (const change of switches) {
      emitConstructionPolicySet(pd, change.from, change.to, change.field, change.value, change.asked);
    }
    content = setOrInsertField(
      content,
      "## Runtime State",
      "Unit Ownership",
      value,
    );
    // The home of team-built work, recorded once as teams are chosen: every copy
    // of the workspace then knows where its claims are.
    const home = value === "team" && current !== "team" && homeLocation(content) === null
      ? buildOutHomeLocation(pd, teammateTook, (dirName, space) => planHomeAddress(pd, dirName, space))
      : null;
    if (home !== null) content = recordHomeLocation(content, home);
    if (value === "solo") content = removeUnitProgressSection(content);
    // A teammate's take of solo work keeps the approvals its Units already had:
    // built one at a time with checkpoints, once at each Unit's end
    // (readUnitGateRhythm of the solo state), so the home and the teammate's
    // build approve the same way. The lead chose that for the solo work, so it
    // needs no word of theirs now.
    const keepsOnceAtEnd = teammateTook && value === "team" && current !== "team" &&
      readUnitGateRhythm(before) === "unit-end";
    if (keepsOnceAtEnd) content = setOrInsertField(content, "## Runtime State", UNIT_GATE_RHYTHM_FIELD, "unit-end");
    emitAudit(pd, "UNIT_OWNERSHIP_SET", { Mode: value, ...(home !== null ? { [HOME_LOCATION_FIELD]: home } : {}) });
    if (keepsOnceAtEnd) emitAudit(pd, "UNIT_GATE_RHYTHM_SET", { Rhythm: "unit-end" });
    writeStateFile(pd, content);
    if (switches.length > 0) keepPlanQuestionOver(pd, before, content);
    // Each switch's own line, as the two setters print it. No approval-rhythm
    // change here when the lead picks teams: run before anyone was asked, it
    // would record a choice nobody made; it goes out with the offer
    // (switchBackOnFollowUps) and the staffing question.
    // With no remote, the lead's own record of the work has no copy anywhere else.
    const onlyHere = home !== null && workspaceHomeLocation(pd) === "local"
      ? "This workspace has no remote, so AI-DLC's record of this work and your approvals are only on this computer."
      : null;
    const notice = [...switches.map((change) => constructionPolicyNotice(change.from, change.to, change.field).notice), onlyHere]
      .filter((line): line is string => typeof line === "string")
      .join(" ");
    printLine(JSON.stringify({
      updated: true,
      unit_ownership: value,
      ...(notice !== "" ? { notice } : {}),
    }));
  });
}

function handleSetUnitGateRhythm(given: string[]): void {
  const { values: args, message } = withMessageArg(given);
  const values = ["per-stage", "unit-end"];
  if (args.length < 1) {
    error(`Usage: aidlc-state.ts set-unit-gate-rhythm <${values.join("|")}>`);
  }
  const value = args[0];
  if (!values.includes(value)) {
    error(`Invalid unit gate rhythm "${value}". Valid: ${values.join(", ")}.`);
  }
  const pd = resolveProjectDir(projectDir);
  // Every team's take reads the rhythm from the work's shared plan, so the
  // lead's answer goes there, as their sign-off setting does. Where this
  // checkout keeps no shared plan (before the share) nothing is looked at or
  // asked; where it keeps one and does not lead the work, the lead's word is
  // asked for and nothing is written.
  const shared = leadsKeptPlan(pd) !== null;
  const elsewhere = shared && ledFromElsewhere(pd);
  const name = "the approval setting for the Units";
  withAuditLock(pd, () => {
    let content = readStateFile(pd);
    if (!isTeamUnitOwnership(content)) {
      error(
        "Unit gate rhythm requires Unit Ownership: team. " +
          `Run ${aidlcToolInvocation("state")} set-unit-ownership team first.`,
      );
    }
    const current = readUnitGateRhythm(content);
    if (!unitGateRhythmCanBe(pd, content, value as UnitGateScope)) {
      error(unitGateRhythmStaysLine(pd, content, current));
    }
    // Once at the end of each Unit is fewer approvals than after every stage:
    // it is set on the lead's own word (the message they asked in, or the
    // command run at their own terminal), as a Construction setting's change
    // is, before the who-leads question is put; in a terminal an AI tool runs,
    // the line says to ask in its chat. Back to every stage needs nobody's word.
    const asked = value === "unit-end" && current !== "unit-end"
      ? settingAskedIn(pd, name, message, {
        lowers: true, recovery: (hint) => unattendedHumanPresenceHint(pd, hint).trim(), theirs: () => commandAtPersonsTerminal(),
        host: "have each Unit approved once at its end",
      })
      : { asked: null };
    if ("refusal" in asked) error(asked.refusal);
    if (elsewhere) return;
    content = setOrInsertField(
      content,
      "## Runtime State",
      "Unit Gate Rhythm",
      value,
    );
    emitAudit(pd, "UNIT_GATE_RHYTHM_SET", {
      Rhythm: value,
      ...(asked.asked?.words ? { [PERSONS_WORDS_FIELD]: asked.asked.words } : {}),
      ...(asked.asked ? { [PERSONS_MESSAGE_FIELD]: asked.asked.message } : {}),
    });
    writeStateFile(pd, content);
  });
  const again = `${aidlcToolInvocation("state")} set-unit-gate-rhythm ${value}` +
    (message === undefined ? "" : ` --message ${shellArg(message)}`);
  try {
    if (elsewhere) {
      askWhoLeads(pd, { name, start: "The approval setting for the Units", lead: "the lead's to change", doIt: `change ${name}`, notDone: "changed it" }, again);
    }
    const sent = shared
      ? leadsSettingOnPlan(pd, {
        field: UNIT_GATE_RHYTHM_FIELD,
        name,
        what: value === "unit-end" ? "approvals once at the end of each Unit" : "approvals after every stage",
      }, again)
      : { line: null, changed: false };
    const how = value === "unit-end" ? "once at its end" : "after every stage";
    const notice = [
      sent.line ?? (sent.changed ? `Written on the plan: a Unit taken from now on is approved ${how}; one already taken keeps how it is approved.` : null),
      ...takePlanNotes(),
    ].filter((line): line is string => line !== null && line !== "").join(" ");
    printLine(JSON.stringify({ updated: true, unit_gate_rhythm: value, ...(notice !== "" ? { notice } : {}) }));
  } catch (e) {
    // The lead's word not written, printed as the unit tool prints it.
    printErrorLine(JSON.stringify({ error: errorMessage(e), ...leadWordFields(e) }));
    process.exit(1);
  }
}

// Whether the Units' approvals can take `value` as their rhythm: the setter's
// rule, and the lead's offer is put only while it holds. Each team gate is
// recorded under the rhythm it was asked in (its Gate Scope), and a rhythm
// reads only its own; a Unit started or built so far routes the same under
// either. So the change holds until a Unit's first approval question opens
// under another rhythm than the one asked for: a Unit built before teams,
// asked once at its end, is the end-of-Unit rhythm's already.
export function unitGateRhythmCanBe(pd: string, content: string, value: UnitGateScope): boolean {
  const other = (row: AuditShardEvent): boolean => {
    const scope = auditBlockField(row.block, "Gate Scope") ?? "";
    return (scope === "per-stage" || scope === "unit-end") && scope !== value;
  };
  return value === readUnitGateRhythm(content) || !hasCurrentTeamUnitActivity(pd, content, other);
}

// The rhythm the Units' approvals began under stays for the work. A Unit
// approved to its end would be asked for again under the other rhythm, and
// the line names it.
function unitGateRhythmStaysLine(pd: string, content: string, current: UnitGateScope): string {
  const last = unitMajorConstructionStageSlugs(getField(content, "Scope") ?? "", content, true).at(-1);
  const dag = resolveBoltDag(pd);
  const approved = last === undefined || dag.state !== "ok"
    ? undefined
    : dag.units.find((unit) => unitGateStatus(pd, last, unit, current) === "approved");
  const how = current === "unit-end" ? "once at the end of each Unit" : "after every stage";
  const why = approved === undefined
    ? ""
    : `: that would ask you again for the ${unitPlainName(approved)} Unit, which you approved ` +
      (current === "unit-end" ? "once at its end" : "after every stage");
  return `The Units are already being approved ${how}, so that stays for this work${why}. ` +
    `Carry on with \`${entrySkillInvocation()}\`.`;
}

interface UnitProgressRefreshPayload {
  section: string;
  stage_states: Record<string, CheckboxState>;
}

function refuseUnitProgress(msg: string): never {
  printErrorLine(JSON.stringify({ error: msg }));
  process.exit(1);
}

function parseUnitProgressTable(section: string): {
  preface: string[];
  header: string[];
  separator: string[];
  rows: Map<string, string[]>;
  order: string[];
} {
  const lines = section.split(/\r?\n/);
  const firstTableLine = lines.findIndex((line) => line.startsWith("|"));
  if (firstTableLine < 0) refuseUnitProgress("Invalid Unit Progress table.");
  const table = lines.slice(firstTableLine).map((line) =>
    line.split("|").slice(1, -1).map((cell) => cell.trim())
  );
  if (
    table.length < 2 ||
    table[0][0]?.toLowerCase() !== "unit" ||
    table[1].length !== table[0].length
  ) {
    refuseUnitProgress("Invalid Unit Progress table header.");
  }
  const header = table[0];
  const separator = table[1];
  const rows = new Map<string, string[]>();
  const order: string[] = [];
  for (const cells of table.slice(2)) {
    if (
      cells.length !== header.length ||
      cells.every((cell) => /^-+$/.test(cell))
    ) {
      continue;
    }
    rows.set(cells[0], cells);
    order.push(cells[0]);
  }
  return {
    preface: lines.slice(0, firstTableLine),
    header,
    separator,
    rows,
    order,
  };
}

function foldUnitProgressSection(
  currentSection: string,
  authoritativeSection: string,
  unit: string,
): string {
  const current = parseUnitProgressTable(currentSection);
  const authoritative = parseUnitProgressTable(authoritativeSection);
  const target = authoritative.rows.get(unit);
  if (!target) {
    refuseUnitProgress(`Authoritative Unit Progress has no row for "${unit}".`);
  }
  const currentIndex = new Map(
    current.header.map((name, index) => [name, index]),
  );
  const rows = authoritative.order.map((rowUnit) => {
    if (rowUnit === unit) return `| ${target.join(" | ")} |`;
    const before = current.rows.get(rowUnit);
    const derived = authoritative.rows.get(rowUnit);
    if (!before || !derived) {
      refuseUnitProgress(
        `Cannot preserve non-target Unit Progress row "${rowUnit}".`,
      );
    }
    const preserved = authoritative.header.map((name, index) => {
      const oldIndex = currentIndex.get(name);
      return oldIndex === undefined ? derived[index] : before[oldIndex];
    });
    return `| ${preserved.join(" | ")} |`;
  });
  return [
    ...authoritative.preface,
    `| ${authoritative.header.join(" | ")} |`,
    `| ${authoritative.separator.join(" | ")} |`,
    ...rows,
  ].join("\n");
}

function handleRefreshUnitProgress(
  args: string[],
  quiet = false,
  foldUnit?: string,
  foldOwner?: string,
  afterWrite?: () => void,
): void {
  const payloadRaw = getFlagValue(args, "--payload");
  if (!payloadRaw) {
    refuseUnitProgress(
      "Usage: aidlc-state.ts refresh-unit-progress --payload <base64url-json>",
    );
  }
  let payload: UnitProgressRefreshPayload;
  try {
    payload = JSON.parse(
      Buffer.from(payloadRaw, "base64url").toString("utf-8"),
    ) as UnitProgressRefreshPayload;
  } catch (e) {
    refuseUnitProgress(`Invalid unit progress payload: ${errorMessage(e)}`);
  }
  if (
    typeof payload.section !== "string" ||
    !payload.section.startsWith("## Unit Progress\n") ||
    payload.stage_states === null ||
    typeof payload.stage_states !== "object"
  ) {
    refuseUnitProgress("Invalid unit progress payload shape.");
  }
  const sectionTail = payload.section.split("\n").slice(1).join("\n");
  if (
    /^#{1,6}\s/m.test(sectionTail) ||
    /^- \*\*[^*]+\*\*:/m.test(sectionTail)
  ) {
    refuseUnitProgress(
      "Invalid unit progress payload: embedded headings and state field lines are forbidden.",
    );
  }
  const pd = resolveProjectDir(projectDir);
  withAuditLock(pd, () => {
    let content = readStateFile(pd);
    const before = content;
    if (!isTeamUnitOwnership(content)) {
      refuseUnitProgress(
        "Refusing Unit Progress refresh: Unit Ownership is not team.",
      );
    }
    if (getField(content, "Construction Iteration")?.trim() !== "unit-major") {
      refuseUnitProgress(
        "Refusing Unit Progress refresh: Construction Iteration must be unit-major.",
      );
    }
    let authoritative: ReturnType<typeof deriveTeamUnitProgressModel>;
    try {
      authoritative = deriveTeamUnitProgressModel(
        pd,
        content,
        undefined,
        foldUnit ? new Set([foldUnit]) : undefined,
        foldUnit && foldOwner
          ? { ownerOverrides: new Map([[foldUnit, foldOwner]]) }
          : undefined,
      );
    } catch (e) {
      refuseUnitProgress(
        `Refusing Unit Progress refresh: ${errorMessage(e)}`,
      );
    }
    const suppliedStates = Object.entries(payload.stage_states).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    const authoritativeStates = Object.entries(authoritative.stageStates).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    if (
      payload.section !== authoritative.section ||
      JSON.stringify(suppliedStates) !== JSON.stringify(authoritativeStates)
    ) {
      refuseUnitProgress(
        "Refusing Unit Progress refresh: payload does not match authoritative DAG/artifact/receipt/gate evidence.",
      );
    }
    // A fold keeps the other Units' rows as main has them. A main that never
    // walked Construction has no table to keep: it gets the whole section.
    const section = foldUnit && unitProgressSectionRange(content)
      ? foldUnitProgressSection(
        currentUnitProgressSection(content),
        authoritative.section,
        foldUnit,
      )
      : authoritative.section;
    content = upsertUnitProgressSection(content, section);
    const stageEntries = Object.entries(authoritative.stageStates);
    const completedNow: string[] = [];
    for (const [slug, state] of stageEntries) {
      if (!isCheckboxState(state)) {
        refuseUnitProgress(
          `Invalid derived checkbox state for "${slug}": ${state}`,
        );
      }
      const stage = findStageBySlug(slug);
      if (
        stage?.phase !== "construction" ||
        stage.for_each !== "unit-of-work"
      ) {
        refuseUnitProgress(`Invalid Unit Progress stage: ${slug}`);
      }
      content = setCheckbox(withStageProgressRow(content, slug), slug, state);
      if (
        state === "completed" &&
        (
          getSlugState(before, slug) !== "completed" ||
          !hasStageAuditEvent(pd, "STAGE_COMPLETED", slug)
        )
      ) {
        completedNow.push(slug);
      }
    }

    const allBlockStagesComplete =
      stageEntries.length > 0 &&
      stageEntries.every(([, state]) => state === "completed");
    const blockSlugs = stageEntries.map(([slug]) => slug);
    const currentSlug = getField(content, "Current Stage") ?? "";
    let started: string | null = null;
    let phaseBoundary = false;
    let workflowCompleted = false;
    let completedFinalStage: NonNullable<ReturnType<typeof findStageBySlug>> | null =
      null;
    if (allBlockStagesComplete && blockSlugs.includes(currentSlug)) {
      const finalSlug = blockSlugs[blockSlugs.length - 1];
      const workflowScope = getField(content, "Scope") ?? "";
      const finalStage = findStageBySlug(finalSlug);
      const next = nextInScopeStage(finalSlug, workflowScope, content);
      if (finalStage && next) {
        const nextAfter = nextInScopeStage(next.slug, workflowScope, content);
        const timestamp = isoTimestamp();
        phaseBoundary = finalStage.phase !== next.phase;
        content = setCheckbox(withStageProgressRow(content, next.slug), next.slug, "in-progress");
        content = setField(content, "Current Stage", next.slug);
        content = setField(content, "Lifecycle Phase", next.phase.toUpperCase());
        content = setField(content, "Next Stage", nextAfter?.slug ?? "none");
        content = setField(content, "In Progress", next.slug);
        content = setField(content, "Active Agent", next.lead_agent);
        content = setField(content, "Status", "Running");
        content = setField(content, "Last Updated", timestamp);
        content = setField(content, "Last Completed Stage", finalSlug);
        content = setField(content, "Next Action", `Execute ${next.name}`);
        if (phaseBoundary) {
          content = setPhaseProgress(content, finalStage.phase, "Verified");
          content = setPhaseProgress(content, next.phase, "Active");
        }
        started = next.slug;
      } else if (
        finalStage &&
        getField(before, "Status") !== "Completed"
      ) {
        const timestamp = isoTimestamp();
        content = setField(content, "Current Stage", finalSlug);
        content = setField(content, "Status", "Completed");
        content = setField(content, "Last Updated", timestamp);
        content = setField(content, "Last Completed Stage", finalSlug);
        content = setField(content, "In Progress", "none");
        content = setField(content, "Next Stage", "none");
        content = setField(content, "Next Action", "Workflow complete");
        content = setPhaseProgress(content, finalStage.phase, "Verified");
        workflowCompleted = true;
        completedFinalStage = finalStage;
      }
    }
    content = setField(
      content,
      "Completed",
      String(countCheckboxes(content, "completed")),
    );
    try {
      for (const slug of completedNow) {
        const stage = findStageBySlug(slug);
        if (!hasTeamAttemptStageAuditEvent(pd, "STAGE_STARTED", slug)) {
          emitAudit(pd, "STAGE_STARTED", {
            Stage: slug,
            Agent: stage?.lead_agent ?? "",
          });
        }
        emitAudit(pd, "STAGE_COMPLETED", {
          Stage: slug,
          Details: `Stage ${stage?.name ?? slug} completed from team Unit Progress`,
        });
      }
      if (started) {
        const next = findStageBySlug(started);
        if (phaseBoundary) {
          emitAudit(pd, "PHASE_COMPLETED", {
            "From phase": "construction",
            "To phase": next?.phase ?? "",
            "Stages completed": String(countCheckboxes(content, "completed")),
          });
          emitAudit(pd, "PHASE_VERIFIED", {
            "Phase boundary": `construction → ${next?.phase ?? ""}`,
          });
          emitAudit(pd, "PHASE_STARTED", {
            Phase: next?.phase ?? "",
            Scope: getField(content, "Scope") ?? "",
          });
        }
        emitAudit(pd, "STAGE_STARTED", {
          Stage: started,
          Agent: next?.lead_agent ?? "",
          ...answerModeStageStartedFields(pd),
        });
      }
      if (workflowCompleted && completedFinalStage) {
        const scope = getField(content, "Scope") ?? "";
        emitAudit(pd, "PHASE_COMPLETED", {
          "From phase": completedFinalStage.phase,
          "To phase": "(end)",
          "Stages completed": String(countCheckboxes(content, "completed")),
        });
        emitAudit(pd, "PHASE_VERIFIED", {
          "Phase boundary": `${completedFinalStage.phase} → end`,
        });
        emitAudit(pd, "WORKFLOW_COMPLETED", {
          Scope: scope,
          Details:
            `Scope: ${scope}, ${countCheckboxes(content, "completed")} stages completed`,
          ...workflowRollupFields(pd),
        });
      }
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    if (workflowCompleted) {
      const completedIntentDir = activeIntent(pd);
      if (completedIntentDir) {
        updateIntentStatus(pd, completedIntentDir, "complete");
      }
    }
    afterWrite?.();
    if (!quiet) {
      printLine(JSON.stringify({
        refreshed: true,
        completed: completedNow,
        started,
        workflow_completed: workflowCompleted,
      }));
    }
  });
}

function handleFoldUnitMerge(args: string[]): void {
  const unit = getFlagValue(args, "--unit");
  const pinnedOid = getFlagValue(args, "--pinned-oid");
  const generationRaw = getFlagValue(args, "--generation");
  if (!unit || !pinnedOid || !generationRaw) {
    error(
      "Usage: aidlc-state.ts fold-unit-merge --unit <unit> --pinned-oid <oid> --generation <n>",
    );
  }
  const generation = Number(generationRaw);
  if (!Number.isInteger(generation) || generation < 1) {
    error("--generation must be a positive integer.");
  }
  const pd = resolveProjectDir(projectDir);
  const existing = readUnitMergeTransaction(pd, unit);
  if (
    !existing ||
    existing.pinned_oid !== pinnedOid ||
    existing.generation !== generation ||
    !existing.git_commit_oid ||
    !["git-landed", "state-folded", "complete"].includes(existing.status)
  ) {
    error(`No git-landed Unit merge transaction matches "${unit}" at ${pinnedOid}.`);
  }
  const transaction = existing;
  const mergeCommitOid = transaction.git_commit_oid!;
  const space = activeSpace(pd);
  const intentUuid = activeIntentUuid(pd, space);
  if (
    !intentUuid ||
    transaction.space !== space ||
    transaction.intent_uuid !== intentUuid
  ) {
    error(`Unit "${unit}" merge transaction belongs to another active space or intent.`);
  }
  const ancestor = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", mergeCommitOid, "HEAD"],
    { cwd: pd, encoding: "utf-8" },
  );
  if (ancestor.status !== 0) {
    error(
      `Unit "${unit}" merge commit ${mergeCommitOid} is not present on main.`,
    );
  }
  const parents = spawnSync(
    "git",
    ["show", "-s", "--format=%P", mergeCommitOid],
    { cwd: pd, encoding: "utf-8" },
  );
  if (
    parents.status !== 0 ||
    parents.stdout.trim().split(/\s+/)[1] !== pinnedOid
  ) {
    error(`Unit "${unit}" has no controlled merge commit for pinned OID ${pinnedOid}.`);
  }
  const mainShard = auditShardName(pd);
  const mainRows = readAuditShardEvents(pd)
    .filter((row) => basename(row.shard) === mainShard)
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
      return a.pos - b.pos;
    });
  const gate = mainRows
    .filter(
      (row) =>
        (row.event === "GATE_APPROVED" || row.event === "GATE_REJECTED") &&
        auditBlockField(row.block, "Stage") === "unit-merge" &&
        auditBlockField(row.block, "Unit") === unit &&
        auditBlockField(row.block, "Pinned OID") === pinnedOid &&
        auditBlockField(row.block, "Attempt Generation") ===
          String(generation) &&
        auditBlockField(row.block, "Gate Scope") === "unit-merge",
    )
    .at(-1);
  if (gate?.event !== "GATE_APPROVED") {
    error(`Unit "${unit}" has no current approved merge-gate receipt.`);
  }
  const gateStrategy = auditBlockField(gate.block, "Strategy");
  const gateTarget = auditBlockField(gate.block, "Target branch");
  const branch = spawnSync("git", ["branch", "--show-current"], {
    cwd: pd,
    encoding: "utf-8",
  });
  if (
    gateStrategy !== "merge" ||
    !gateTarget ||
    branch.status !== 0 ||
    branch.stdout.trim() !== gateTarget ||
    transaction.target_branch !== gateTarget
  ) {
    error(`Unit "${unit}" merge-gate strategy or target does not match main.`);
  }
  const authorization = transaction.state_fold_authorized;
  if (!authorization) {
    error(
      `Unit "${unit}" state fold has no land-bound claim authorization.`,
    );
  }
  if (authorization.owner !== transaction.owner) {
    error(
      `Unit "${unit}" merge journal owner does not match the pinned claim owner.`,
    );
  }
  const liveAuthorized =
    authorization.mode === "live-claim" &&
    authorization.observed_oid === pinnedOid &&
    eventMatchesClaimAttempt(
      pd,
      `**Unit**: ${unit}\n**Attempt Generation**: ${generation}\n`,
      unit,
    );
  const releasedAuthorized =
    authorization.mode === "released-after-git" &&
    transaction.released_after_git !== undefined &&
    authorization.observed_oid ===
      transaction.released_after_git.tombstone_oid &&
    transaction.released_after_git.tombstone_generation === generation + 1 &&
    mainRows.some(
      (row) =>
        row.event === "RECOVERY_COMPLETED" &&
        auditBlockField(row.block, "Recovery") ===
          "unit-merge-released-attempt" &&
        auditBlockField(row.block, "Unit") === unit &&
        auditBlockField(row.block, "Pinned OID") === pinnedOid &&
        auditBlockField(row.block, "Attempt Generation") ===
          String(generation) &&
        auditBlockField(row.block, "Tombstone OID") ===
          transaction.released_after_git?.tombstone_oid &&
        auditBlockField(row.block, "Tombstone Generation") ===
          String(
            transaction.released_after_git?.tombstone_generation,
          ) &&
        auditBlockField(row.block, "User Input") ===
          transaction.released_after_git?.user_input,
    );
  if (!liveAuthorized && !releasedAuthorized) {
    error(`Unit "${unit}" merge attempt generation is no longer current.`);
  }

  const liveState = readStateFile(pd);
  if (!isTeamUnitOwnership(liveState)) {
    error("Unit merge folding requires Unit Ownership: team.");
  }
  const model = deriveTeamUnitProgressModel(
    pd,
    liveState,
    undefined,
    new Set([unit]),
    {
      ownerOverrides: new Map([[unit, authorization.owner]]),
    },
  );
  const payload = Buffer.from(
    JSON.stringify({
      section: model.section,
      stage_states: model.stageStates,
    }),
    "utf-8",
  ).toString("base64url");
  handleRefreshUnitProgress(
    ["--payload", payload],
    true,
    unit,
    authorization.owner,
    () => {
      const alreadyMerged = readAuditShardEvents(pd).some(
        (row) =>
          row.event === "UNIT_MERGED" &&
          auditBlockField(row.block, "Unit") === unit &&
          auditBlockField(row.block, "Pinned OID") === pinnedOid &&
          auditBlockField(row.block, "Attempt Generation") ===
            String(generation),
      );
      if (!alreadyMerged) {
        appendAuditEntryUnlocked(
          "UNIT_MERGED",
          {
            Unit: unit,
            Owner: authorization.owner,
            "Pinned OID": pinnedOid,
            "Merge commit OID": mergeCommitOid,
            "Attempt Generation": String(generation),
          },
          pd,
        );
      }
    },
  );
  printLine(JSON.stringify({
    folded: true,
    unit,
    pinned_oid: pinnedOid,
    generation,
  }));
}

function handleSyncUnitScopeStage(args: string[]): void {
  const slug = args[0];
  const unit = getFlagValue(args.slice(1), "--unit");
  if (!slug || !unit) {
    error("Usage: aidlc-state.ts sync-unit-scope-stage <stage> --unit <unit>");
  }
  const pd = resolveProjectDir(projectDir);
  withAuditLock(pd, () => {
    let content = readStateFile(pd);
    const stamp = validateLiveUnitScope(pd, unit);
    if (!stamp) error("Scoped Unit stage sync requires a live Unit claim.");
    const stage = findStageBySlug(slug);
    if (
      stage?.phase !== "construction" ||
      stage.for_each !== "unit-of-work"
    ) {
      error(`Stage "${slug}" is not a per-unit Construction stage.`);
    }
    content = setField(content, "Current Stage", slug);
    content = setField(content, "Lifecycle Phase", "CONSTRUCTION");
    content = setField(content, "In Progress", slug);
    content = setField(content, "Active Agent", stage.lead_agent);
    if (getSlugState(content, slug) !== "completed") {
      content = setCheckbox(withStageProgressRow(content, slug), slug, "in-progress");
    }
    content = setField(content, "Last Updated", isoTimestamp());
    writeStateFile(pd, content);
    printLine(JSON.stringify({
      synced: true,
      stage: slug,
      unit,
      generation: stamp.generation,
    }));
  });
}

// park - persist a `Parked` runtime field so the next `aidlc-orchestrate next`
// emits a terminal `parked` directive and the Stop hook lets the turn end
// (issue #367: a clean multi-session exit, so the agent never rubber-stamps
// stages to reach `done`). `Parked` and `Parked At Stage` are runtime-only
// fields (like Skeleton Stance) inserted under `## Runtime State`. Refuses a
// completed workflow (nothing to park). Emits WORKFLOW_PARKED - a recorded
// state event, audit-first under the lock.
//
// AUTONOMY GUARD (issue #365, salvaged from the suspend branch): an unattended
// autonomous Construction run must never park, so the tool refuses `park`
// outright under `Construction Autonomy Mode: autonomous`. This is
// defence-in-depth beside the Stop hook's identical guard: the hook protects
// the unattended turn-end path, this tool refusal protects a direct/scripted
// `aidlc-state.ts park` invocation in an autonomous run. (#365's suspend
// mechanism had no first-class tool verb a swarm could call, so it could guard
// hook-side only; park's `aidlc-state.ts park` is directly invocable, so the
// tool refusal closes a path #365 did not have.)
//
// `attended` is the one exception: a person asked to stop, so their stop wins
// over the autonomous grant (#1411). It is set when the conductor says they
// asked (park --person-asked, or --park on their approval or answer) and a reply
// of theirs is on record since the last gate resolution.
export interface ParkResult {
  parked: true;
  stage?: string;
  timestamp?: string;
  unit?: string;
  checkout_local?: true;
}

// A park the person asked for, in their own words, is theirs. Who asked is the
// conductor's reading of those words (--person-asked); the tool proves only that
// a turn of theirs in this chat stands behind it (personTurnStands). Their stop wins
// over the autonomous grant and is recorded as theirs. On a host whose hooks can
// miss a reply (its hookActivation says so), or in a chat none of whose messages
// reached the record (noMessageOfThisChat), a stop they asked for in an
// attended session under the autonomous grant is theirs too, with a note that no
// reply was on record. The conductor's own park is never theirs: gated work
// pauses unmarked, and a run set to go on by itself goes on (the answer is the
// conductor's next step, not a refusal for the person). A park no person stands
// behind still never stops an unattended autonomous run:
// AIDLC_UNATTENDED is never attended, and a reply means a HUMAN_TURN on record
// (an empty ledger is not one).
function handlePark(args: string[]): void {
  const pd = resolveProjectDir(projectDir);
  const asked = args.includes("--person-asked");
  const attendedSession = humanTurnMintAllowed();
  const autonomous = () => getField(readStateFile(pd), "Construction Autonomy Mode")?.trim() === "autonomous";
  if (!asked && attendedSession && autonomous()) {
    const message = "Not parked: Construction Autonomy Mode is autonomous, as the person chose, so the work goes on. " +
      `If the person asked to stop, run \`${aidlcToolInvocation("orchestrate")} park --person-asked\`; if not, run ` +
      `\`${aidlcToolInvocation("orchestrate")} next\` and carry on.`;
    exitWithError({ message, auditMessage: message, agentGuidance: "person-decided" });
  }
  // Their stop outlives the run's own approvals after it and the one decision
  // the same message gave (personTurnStands).
  const replied = asked && attendedSession && personTurnStands(pd, "request", { stop: true });
  const activation = hookActivation();
  const hostMissesReplies = activation?.missedReply !== undefined || activation?.missesReplies === true;
  const missedReply = asked && attendedSession && !replied && autonomous() &&
    (hostMissesReplies || noMessageOfThisChat(pd));
  const result = parkWorkflow(pd, { attended: replied || missedReply });
  const why = hostMissesReplies ? "this host can miss one" : "none of this chat's messages reached the record";
  printLine(JSON.stringify(missedReply
    ? {
      ...result,
      note: `No reply from the person was on record (${why}), so this stop is recorded as theirs. ` +
        "Tell them in one line that the work is parked and resumes when they ask.",
    }
    : result));
}

// A chat the engine can name (Claude Code's and Codex's shells name it, and the
// session-start hook's map does elsewhere) with no message on the record: its
// hooks are off, or its prompt hook never runs, so no stop typed there could be
// on record. With the hooks running, every chat's message is, the grant's
// included. A row naming no chat counts as this chat's, as personTurnStands
// reads it, and a chat the engine cannot name proves nothing.
export function noMessageOfThisChat(pd: string): boolean {
  try {
    const chat = resolveInvokingSessionId(pd);
    if (chat === null) return false;
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(pd, undefined, undefined, unreadable);
    return unreadable.length === 0 && !rows.some((row) =>
      row.event === "HUMAN_TURN" && (auditBlockField(row.block, "Session") ?? chat) === chat
    );
  } catch {
    return false;
  }
}

// The person's words that stop the work here, and the message that holds them,
// kept on the park row as the approval row keeps them: every reply of theirs
// in this chat that no decision has used yet (personsGateReply) when a reply of
// theirs stands behind this park (the reading handlePark uses), else the
// message of that standing reply (a decision it gave, or the run's own
// approvals, came after it), else the words of the approval that same reply
// gave (its message gone with the day). None when none were kept (a slash
// line, a no-text turn), when they are a non-answer, or when no reply of
// theirs is behind the park. Nothing here reads meaning into them: the step that resumes
// at the parked stage hands them to the agent, who does.
function parkedWords(pd: string, stage: string): Record<string, string> {
  const fields = (words: string | null, id: string | null): Record<string, string> =>
    words && !isNonAnswer(words)
      ? { [PERSONS_WORDS_FIELD]: words, ...(id ? { [PERSONS_MESSAGE_FIELD]: id } : {}) }
      : {};
  try {
    const standing = standingPersonTurn(pd, "request", { replies: true, stop: true });
    if (standing === null) return {};
    const reply = personsGateReply(pd, resolveInvokingSessionId(pd), stage);
    if (reply.words && !isNonAnswer(reply.words)) return { ...fields(reply.words, reply.messageId), ...windowMessageIds(reply) };
    const standingId = auditBlockField(standing.block, PERSONS_MESSAGE_FIELD);
    const standingMessage = standingId === null ? null : readMessage(pd, standingId);
    if (standingMessage !== null && standingMessage.words !== null) {
      return fields(personsWordsText(standingMessage.words), standingId);
    }
    const rows = sortAttemptEvents(readAuditShardEvents(pd));
    let turnAt = -1;
    for (let i = 0; i < rows.length; i++) if (rows[i].event === "HUMAN_TURN") turnAt = i;
    if (turnAt === -1) return {};
    for (let i = rows.length - 1; i > turnAt; i--) {
      const row = rows[i];
      const theirApproval = row.event === "PLAN_APPROVAL_RECORDED" ||
        (row.event === "GATE_APPROVED" && auditBlockField(row.block, "User Input") !== null &&
          auditBlockField(row.block, "Autonomous") !== "true" &&
          auditBlockField(row.block, APPROVED_TOGETHER_WITH_FIELD) === null);
      if (!theirApproval) continue;
      // An approval row that kept no words of theirs (a Plan Approval receipt)
      // stood on that same turn, whose message holds them.
      const turnId = auditBlockField(rows[turnAt].block, PERSONS_MESSAGE_FIELD);
      const kept = turnId === null ? null : readMessage(pd, turnId);
      const words = auditBlockField(row.block, PERSONS_WORDS_FIELD) ??
        (kept && kept.words !== null ? personsWordsText(kept.words) : null);
      return fields(words, auditBlockField(row.block, PERSONS_MESSAGE_FIELD) ?? turnId);
    }
    return {};
  } catch {
    return {};
  }
}

export function parkWorkflow(pd: string, opts: { attended?: boolean } = {}): ParkResult {
  const initialContent = readStateFile(pd);
  const autonomous = getField(initialContent, "Construction Autonomy Mode")?.trim() === "autonomous";
  // One owner for every caller: an unattended run has nobody to resume it, so
  // it never parks itself under the autonomous grant, whatever the caller says.
  if (autonomous && !humanTurnMintAllowed()) {
    error(
      "Refusing to park: AIDLC_UNATTENDED=1 is set and Construction Autonomy Mode is autonomous, so nobody is " +
        "here to resume the run; it keeps moving.",
    );
  }
  if (opts.attended !== true && autonomous) {
    error(
      "Refusing to park: Construction Autonomy Mode is autonomous and no reply from the person is on record " +
        "since the last decision, so the run keeps moving. When the person asks to stop, park then: their " +
        "stop wins over the autonomous grant. If their stop is not on record, run " +
        `\`${aidlcToolInvocation("bolt")} set-autonomy --mode gated\` (Construction then stops for approval at ` +
        "each Bolt, after they resume too), then park.",
    );
  }
  // A checkout that holds a Unit claim parks that Unit there; any other parks
  // the work, a lead's whose teams hold the Units included. Not
  // validateLiveUnitScope: it refuses Unit work, and a park is never Unit work.
  const scopeStamp = readApplicableTeamUnitScopeStamp(pd, initialContent);
  if (scopeStamp) {
    writeFileSync(
      unitParkedPath(pd),
      `${JSON.stringify({
        unit: scopeStamp.unit,
        generation: scopeStamp.generation,
        parked_at: isoTimestamp(),
      })}\n`,
      "utf-8",
    );
    writeErr(
      `[aidlc] warning: parked Unit "${scopeStamp.unit}" locally from its checkout stamp; ` +
        "claim liveness was not required and will be rechecked at the next claim-sensitive boundary.\n",
    );
    return { parked: true, unit: scopeStamp.unit, checkout_local: true };
  }
  // The person's park, and the Parked time of theirs it replaces: Code Generation's accounting takes its listing after the lock.
  const { parked, theirs } = withAuditLock(pd, (): { parked: ParkResult; theirs: { state: string; standing: string | null } | null } => {
    let content = readStateFile(pd);
    const standing = parkedByThePerson(content) ? getField(content, "Parked") : null;
    const status = getField(content, "Status");
    if (status === "Completed") {
      error("Workflow is already Completed - nothing to park.");
    }
    if (status === "Archived") {
      error(
        "Workflow is Archived - nothing to park. Bring it back first with " +
          `\`${entrySkillInvocation()} intent unarchive <name>\`.`,
      );
    }
    const currentSlug = getField(content, "Current Stage") ?? "";
    if (currentSlug.length === 0) {
      error("State file has no Current Stage - cannot park.");
    }
    const timestamp = isoTimestamp();
    // The conductor's own park after a reply that asked for something else
    // keeps none of it: the step that resumes here calls these words their stop.
    const words = opts.attended === true ? parkedWords(pd, currentSlug) : {};
    emitAudit(pd, "WORKFLOW_PARKED", { Stage: currentSlug, ...words });
    content = setOrInsertField(content, "## Runtime State", "Parked", timestamp);
    content = setOrInsertField(content, "## Runtime State", "Parked At Stage", currentSlug);
    // A person's park is theirs to resume, so the Stop hook lets it end an
    // autonomous turn; it still keeps every other autonomous run moving.
    content = opts.attended === true
      ? setOrInsertField(content, "## Runtime State", "Parked By", "person")
      : removeField(content, "Parked By");
    content = setField(content, "Last Updated", timestamp);
    writeStateFile(pd, content);
    return {
      parked: { parked: true, stage: currentSlug, timestamp },
      theirs: parkedByThePerson(content) ? { state: content, standing } : null,
    };
  });
  if (theirs !== null) keepParkListing(pd, theirs.state, "paused", theirs.standing);
  return parked;
}

// unpark - clear the `Parked` / `Parked At Stage` fields on explicit re-entry
// (the resume flow calls this), so subsequent plain `next` calls no longer
// emit `parked`. Idempotent: clearing absent fields is a no-op.
function handleUnpark(_args: string[]): void {
  const pd = resolveProjectDir(projectDir);
  const scopeStamp = readApplicableTeamUnitScopeStamp(pd);
  if (scopeStamp) {
    const wasParked = existsSync(unitParkedPath(pd));
    try {
      unlinkSync(unitParkedPath(pd));
    } catch {
      // Idempotent.
    }
    printLine(JSON.stringify({
      unparked: true,
      was_parked: wasParked,
      checkout_local: true,
    }));
    return;
  }
  // The person's park it lifts: Code Generation's accounting takes the files as the park leaves them, after the lock.
  const theirs = withAuditLock(pd, (): string | null => {
    let content = readStateFile(pd);
    const wasParked = (getField(content, "Parked") ?? "").trim().length > 0;
    const lifted = parkedByThePerson(content) ? content : null;
    // Remove the runtime markers (no-op if absent - unpark is idempotent).
    content = parkLifted(content);
    if (wasParked) {
      const ts = isoTimestamp();
      emitAudit(pd, "WORKFLOW_UNPARKED", {});
      content = setField(content, "Last Updated", ts);
    }
    writeStateFile(pd, content);
    printLine(JSON.stringify({ unparked: true, was_parked: wasParked }));
    return lifted;
  });
  if (theirs !== null) keepParkListing(pd, theirs, "resumed");
}

// unit <start|pause|resume|complete> --stage <slug> --unit <name>
//        [--reason <text>] [--next-action <text>] [--set-aside-for <unit>] [--wave]
//
// Unit-of-work lifecycle receipts for INLINE per-unit Construction stages
// (for_each: unit-of-work, mode: inline). The engine's coverage walk
// (aidlc-orchestrate.ts unitCovered) treats UNIT_COMPLETED as the completion
// signal and artifact existence as the evidence checked HERE, at emit time —
// so a paused or partially-written unit can never be mistaken for a finished
// one just because its files exist. UNIT_PAUSED requires --reason and
// --next-action so a resumed session (or another machine) lands on the exact
// checkpoint; the runtime `Active Unit` / `Unit State` fields mirror the
// latest receipt for cheap status reads. The autonomous swarm keeps its own
// SWARM_UNIT_* ledger (aidlc-swarm.ts) — this verb is the interactive twin.
//
// Single-active-unit invariant: `start` refuses while another unit this
// checkout holds (unitsHeldHere) is non-terminal on the same stage
// (started/resumed/paused without a later UNIT_COMPLETED), so resume/restart
// races cannot create two active units. `resume` refuses unless the named unit
// is paused and no other unit of the stage is in progress. A pause with
// `--set-aside-for <unit>` sets the unit aside for that other unit (#1411: the
// person asked for its work meanwhile), so it does not stop that unit from
// starting this stage.
function handleUnit(args: string[]): void {
  const action = args[0];
  const VALID_UNIT_ACTIONS = new Set(["start", "pause", "resume", "complete"]);
  if (!action || !VALID_UNIT_ACTIONS.has(action)) {
    error(
      `Usage: aidlc-state.ts unit <start|pause|resume|complete> --stage <slug> --unit <name> [--reason <text>] [--next-action <text>] [--set-aside-for <unit>] [--wave] [--message <id>]`,
    );
  }
  const rest = args.slice(1);
  const slug = getFlagValue(rest, "--stage");
  const unit = getFlagValue(rest, "--unit");
  const rawReason = getFlagValue(rest, "--reason");
  const rawNextAction = getFlagValue(rest, "--next-action");
  const waveMode = rest.includes("--wave");
  const setAsideFor = getFlagValue(rest, "--set-aside-for")?.trim();
  // The message the person said to go on without the Unit's review in.
  const namedMessage = getFlagValue(rest, "--message");
  const reason = rawReason?.trim();
  const nextAction = rawNextAction?.trim();
  if (!slug) error("Missing --stage <slug>");
  if (!unit) error("Missing --unit <name>");
  const unitNameError = validateUnitName(unit);
  if (unitNameError) error(unitNameError);
  validateStateLineValue("--reason", rawReason);
  validateStateLineValue("--next-action", rawNextAction);
  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  if (stage.for_each !== "unit-of-work") {
    error(`Stage "${slug}" is not per-unit (for_each: unit-of-work); unit receipts do not apply.`);
  }
  // A unit set aside while already paused keeps its own reason and next action
  // (carried over below), so they need not be given again.
  if (action === "pause" && setAsideFor === undefined) {
    if (!reason) error("unit pause requires --reason <text> (why the unit stopped).");
    if (!nextAction) error("unit pause requires --next-action <text> (the exact next step on resume).");
  }
  if (waveMode && action !== "complete") {
    error("unit --wave is supported only with the complete action.");
  }
  if (setAsideFor !== undefined) {
    if (action !== "pause") error("unit --set-aside-for is supported only with the pause action.");
    const forError = validateUnitName(setAsideFor);
    if (forError) error(forError);
    if (setAsideFor === unit) error("unit --set-aside-for must name another unit.");
  }

  const pd = resolveProjectDir(projectDir);
  validateLiveUnitScope(pd, unit);
  // One lock across read→validate→emit→write (the C2b idiom): the checkpoint
  // read and the receipt append must see one ledger snapshot, or two racing
  // `unit start` calls could both pass the single-active-unit check.
  withAuditLock(pd, () => {
    let content = readStateFile(pd);
    const scope = getField(content, "Scope");
    if (usesStageLevelPerUnitArtifacts(scope, content)) {
      error(
        `Refusing unit ${action} for "${unit}": this work has no Units (Units Generation ` +
          "is not on its plan, or has not run), so this stage runs once at stage level.",
      );
    }

    // Only an engine-eligible autonomous swarm owns SWARM_UNIT_* bookkeeping.
    // The autonomy grant persists across backward jumps, where inline per-unit
    // stages still need this interactive lifecycle ledger.
    if (autonomousSwarmOwnsStage(stage, content, pd)) {
      error(
        `Refusing unit ${action}: Construction Autonomy Mode is autonomous. The swarm referee ` +
          "owns per-unit bookkeeping (SWARM_UNIT_* receipts); interactive unit receipts apply " +
          "only when the engine routes the stage inline.",
      );
    }

    const resolution = resolveBoltDag(pd);
    if (resolution.state === "malformed") {
      error(
        `Refusing unit ${action}: the authoritative unit DAG is ${resolution.reason} ` +
          `(${resolution.detail}). Fix unit-of-work-dependency.md first.`,
      );
    }
    if (resolution.state !== "ok" || !resolution.units.includes(unit)) {
      error(
        `Refusing unit ${action} for "${unit}": it is not in the authoritative unit DAG.`,
      );
    }
    if (setAsideFor !== undefined && !resolution.units.includes(setAsideFor)) {
      error(`Refusing unit pause for "${unit}": "${setAsideFor}" is not in the authoritative unit DAG.`);
    }

    const open = unitOpenCheckpoints(pd, slug);
    const checkpoint = open[0] ?? null;
    // The person picked recording this receipt on the gate's recovery ask.
    const completionPicked = action === "complete" && !checkpoint &&
      guardRecoveryAskSelected(pd, content, slug, unit, "record-unit-completion");
    let pauseReason = reason;
    let pauseNextAction = nextAction;

    // Consult the live route before any serial receipt can change it. A fresh
    // wave has no completion receipt yet, and old wave receipts can remain
    // after an explicit switch to unit-major, so ledger mode is insufficient.
    // The route check is read-only and shares this lock's ledger snapshot.
    const routed = action === "complete"
      ? {}
      : readEngineUnitDirective(pd, slug, unit, action, stateSessionOverride, error);
    // A Unit's questions before the wave are the wave's own step.
    if (routesWave(routed, slug)) {
      if (!routed.wave) {
        throw new UnitWaveRouteRefusalError(
          `Refusing unit ${action} for "${unit}" of "${slug}": this step asks ` +
            `${typeof routed.unit === "string" ? routed.unit : unit}'s questions before the stage's wave builds it, ` +
            "and a serial Unit receipt here would drop that wave. Ask them, then run " +
            `\`${aidlcToolInvocation("orchestrate")} next\`.`,
        );
      }
      throw new UnitWaveRouteRefusalError(
        `Refusing unit ${action} for "${unit}" of "${slug}": a wave is active for this stage ` +
          "(the orchestration engine currently routes it as a batch). " +
          "A wave has no single active unit - every entry settles through " +
          `\`${aidlcToolInvocation("state")} unit complete --wave --stage ${slug} --unit <name>\`. A bare ` +
          `\`${action}\` would append a serial receipt and ` +
          "drop the deterministic batch path for every remaining unit of the stage. " +
          "Use `unit complete --wave` instead.",
      );
    }

    if (waveMode) {
      if (checkpoint) {
        error(
          `Refusing wave completion for unit "${unit}" of "${slug}": serial unit ` +
            `"${checkpoint.unit}" is ${checkpoint.state}. Complete or resume that checkpoint first.`,
        );
      }
      requireEngineRoutedWaveUnit(pd, slug, unit);
    } else if (action === "start") {
      // A unit set aside for this one does not stand in its way.
      const blocking = open.find((other) =>
        other.unit !== unit && !(other.state === "paused" && other.setAsideFor === unit)
      );
      if (blocking) {
        error(
          `Refusing to start unit "${unit}" for "${slug}": unit "${blocking.unit}" is ${blocking.state}` +
            `${blocking.reason ? ` (reason: ${blocking.reason})` : ""}. ` +
            `${blocking.state === "paused" ? `Resume it (${aidlcToolInvocation("state")} unit resume --stage ${slug} --unit ${blocking.unit}) or complete it first.` : "Complete it first."} ` +
            "One active unit at a time.",
        );
      }
      const own = open.find((entry) => entry.unit === unit);
      if (own) {
        // Idempotent re-entry on the same unit: a crashed conductor may re-run
        // start after resume; acknowledge without a duplicate receipt. A Unit
        // started before Unit Stage was recorded gets it here, so a new chat
        // and the recovery remedies see the Unit's own step (#1411).
        if (!getField(content, "Unit Stage") && getField(content, "Active Unit")?.trim() === unit) {
          writeStateFile(pd, setOrInsertField(content, "## Runtime State", "Unit Stage", slug));
        }
        printLine(JSON.stringify({ unit, stage: slug, state: own.state, already_active: true }));
        return;
      }
      requireEngineRoutedUnit(routed, slug, unit);
    } else if (completionPicked) {
      // The gate refused this Unit for a missing UNIT_COMPLETED receipt and the
      // person picked recording it on the open recovery ask: the Unit's work was
      // done without the start receipt, so its completion is recorded from the
      // artifacts, which are still checked below (#1289).
    } else if (action === "pause" || action === "complete") {
      if (!checkpoint || checkpoint.unit !== unit) {
        // The refusal names the step that is true for this unit. A unit whose
        // completion receipt stands has nothing left to do, and "start it
        // first" would send the agent round the start/complete loop again.
        if (unitCompletedReceipts(pd, slug).has(unit)) {
          error(
            `Refusing to ${action} unit "${unit}" for "${slug}": it is already completed. ` +
              `Nothing more to do for it; run \`${aidlcToolInvocation("orchestrate")} next\` for the next step.`,
          );
        }
        error(
          `Refusing to ${action} unit "${unit}" for "${slug}": it is not the active unit` +
            `${checkpoint
              ? ` (active: "${checkpoint.unit}", ${checkpoint.state})`
              : ` (no unit is active; start it first with \`${aidlcToolInvocation("state")} unit start --stage ${slug} --unit ${unit}\`)`}.`,
        );
      }
      if (action === "pause" && setAsideFor !== undefined && (!reason || !nextAction)) {
        if (checkpoint.state !== "paused") {
          error("unit pause requires --reason <text> and --next-action <text> for a unit in progress.");
        }
        pauseReason = reason || checkpoint.reason || undefined;
        pauseNextAction = nextAction || checkpoint.nextAction || undefined;
        if (!pauseReason || !pauseNextAction) {
          error("unit pause requires --reason <text> and --next-action <text>: the paused unit has none to keep.");
        }
      }
      if (action === "complete" && checkpoint.state === "paused") {
        error(
          `Refusing to complete unit "${unit}" for "${slug}": it is paused` +
            `${checkpoint.reason ? ` (reason: ${checkpoint.reason})` : ""}. Resume it first ` +
            `(${aidlcToolInvocation("state")} unit resume --stage ${slug} --unit ${unit}); a paused unit's work is not done.`,
        );
      }
    } else if (action === "resume") {
      // The named unit's own pause, and no other unit of the stage in progress:
      // a unit set aside for another can be picked up again (#1411).
      const own = open.find((entry) => entry.unit === unit);
      const active = open.find((entry) => entry.unit !== unit && entry.state === "in-progress");
      if (active === undefined && own?.state === "in-progress") {
        let healed = setOrInsertField(content, "## Runtime State", "Active Unit", unit);
        healed = setOrInsertField(healed, "## Runtime State", "Unit Stage", slug);
        healed = setOrInsertField(healed, "## Runtime State", "Unit State", "in-progress");
        healed = removeField(healed, "Unit Pause Reason");
        healed = removeField(healed, "Unit Next Action");
        if (healed !== content) writeStateFile(pd, healed);
        printLine(JSON.stringify({
          unit,
          stage: slug,
          state: "in-progress",
          already_active: true,
          warning: `Unit "${unit}" is already in progress on "${slug}"; nothing to resume.`,
        }));
        return;
      }
      if (own?.state !== "paused" || active) {
        const shown = active ?? checkpoint;
        error(
          `Refusing to resume unit "${unit}" for "${slug}": it is not the paused unit` +
            `${shown ? ` (active: "${shown.unit}", ${shown.state})` : " (no unit is active)"}.`,
        );
      }
    }

    // The receipt also waits for the Unit's review: a request that is open with
    // no verdict means a reviewer's finding is still owed, and a receipt over it
    // hands the walk on with that finding lost (a refused NOT-READY was followed
    // by a completion this way). Only "open and no verdict at all" refuses here;
    // a verdict the record could not verify, a stale receipt and every other
    // freshness, fingerprint or digest question are the gate's, and off under
    // Guard Policy off. The person's words win where the checkpoint lets their
    // approval go over the review (personMayApproveOverUnfinishedReview: not
    // under a strict the team locked in memory): once they have spoken since
    // the last question (their "approve it as it is", which the Unit's
    // checkpoint takes with --over-unfinished-review and which needs this
    // receipt first), or picked recording the receipt on a recovery ask, the
    // receipt records and the review stays owed at the gate.
    if (action === "complete" && !waveMode && !completionPicked) {
      const owed = openUnitReview(pd, content, stage, unit);
      const theirsMayWin = owed !== null && personMayApproveOverUnfinishedReview(pd, content);
      // Their words are the message the agent names (--message), proved.
      let theirsSaid = false;
      if (theirsMayWin && namedMessage !== undefined) {
        const proof = proveMessage(pd, namedMessage, "request", { request: true });
        if ("refusal" in proof) error(proof.refusal);
        theirsSaid = true;
      }
      if (owed !== null && !(theirsMayWin && theirsSaid)) {
        const request =
          `${aidlcToolInvocation("log")} review --stage ${slug} --reviewer ${owed.reviewer} ` +
          `--unit ${unit} --iteration ${owed.iteration}`;
        const theirs = theirsMayWin
          ? ` ${requestMessageStep(pd, "If the person says to go on without this review, run this completion again " +
            "with --message <id>, the message they said it in.")} Their approval (the Unit checkpoint's ` +
            "`verify --over-unfinished-review`, or the stage gate) goes over the review."
          : " Finish it first, without asking the person: your team set Guard Policy to strict for everyone on " +
            "this repo, so their words do not go over this review.";
        error(
          owed.requestAgain
            ? `Refusing to complete unit "${unit}" for "${slug}": its review (iteration ${owed.iteration}) was ` +
              `requested before its outputs changed, so request it again with \`${request}\` and record the ` +
              "verdict with the same command plus `--verdict <READY|NOT-READY>`." + theirs
            : `Refusing to complete unit "${unit}" for "${slug}": its review (iteration ${owed.iteration}) is ` +
              `still waiting for a verdict. Record it with \`${request} --verdict <READY|NOT-READY>\`; if the ` +
              "reviewer gave none, rerun that command with `--retry-pending` instead and dispatch the reviewer " +
              "again." + theirs,
        );
      }
    }

    // A Unit's Code Generation completes only once its plan no longer holds it
    // (codeGenerationCompletionPlanWaits says when); the plan's question is
    // `next`'s. The remedy the person picked at the recovery question is theirs.
    const planWaits = action === "complete" && slug === "code-generation" &&
      !guardRecoveryAnswerAdmits(readActiveDirectiveMarker(pd, content), ["engine", "state", "unit", ...args], pd) &&
      codeGenerationCompletionPlanWaits(pd, content, [unit]);
    if (planWaits) {
      error(`Refusing to complete unit "${unit}" for "${slug}": ${codeGenerationPlanWaitsStep(undefined, planWaits === "plan-review")}`);
    }

    // UNIT_COMPLETED is receipt-plus-evidence: the receipt commits only when
    // every applicable required artifact for THIS unit exists on disk. This is
    // the claim-1 inversion — the artifact walk moved from "is the transition"
    // to "is checked by the transition".
    if (action === "complete" && !artifactGuardDisabled(pd)) {
      const missing = missingUnitArtifacts(pd, stage, unit);
      if (missing.length > 0) {
        error(
          `Refusing to complete unit "${unit}" for "${slug}": required artifacts are missing on disk ` +
            `(${missing.join(", ")}). Write the unit's artifacts before completing it.`,
        );
      }
    }

    const waveFingerprint =
      action === "complete" && waveMode
        ? reviewArtifactFingerprint(pd, stage, unit, {
            requireRequiredArtifacts: true,
          })
        : null;
    if (action === "complete" && waveMode && waveFingerprint === null) {
      error(
        `Refusing wave completion for unit "${unit}" of "${slug}": the final artifact fingerprint could not be computed.`,
      );
    }

    let eventType: string;
    if (action === "start") eventType = "UNIT_STARTED";
    else if (action === "pause") eventType = "UNIT_PAUSED";
    else if (action === "resume") eventType = "UNIT_RESUMED";
    else eventType = "UNIT_COMPLETED";
    const fields: Record<string, string> = {
      Stage: slug,
      Unit: unit,
      "Run floor": unitLifecycleRunFloorForProject(
        pd,
        slug,
        getField(content, "Construction Iteration")?.trim() === "unit-major" ||
          getField(content, "Construction Checkpoints") === "enabled",
        unit,
        undefined,
        unitScopedLifecycleFloors(content),
      ),
      ...claimAttemptFields(pd, unit),
      ...(waveMode
        ? {
            Mode: "wave",
            "Artifact Fingerprint": waveFingerprint ?? "",
          }
        : {}),
    };
    if (pauseReason) fields.Reason = pauseReason;
    if (pauseNextAction) fields["Next Action"] = pauseNextAction;
    if (setAsideFor) fields["Set Aside For"] = setAsideFor;

    try {
      emitAudit(pd, eventType, fields);
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    // A Unit the lead's project starts that nobody has a record of gets one, as the lead's own take.
    if (action === "start") recordLeadsOwnStart(pd, unit);

    // Mirror the latest checkpoint into runtime state for cheap status reads
    // (audit stays the source of truth — these fields are a cache, exactly like
    // Parked / Parked At Stage).
    const timestamp = isoTimestamp();
    if (action === "complete") {
      content = removeField(content, "Active Unit");
      content = removeField(content, "Unit Stage");
      content = removeField(content, "Unit State");
      content = removeField(content, "Unit Pause Reason");
      content = removeField(content, "Unit Next Action");
    } else {
      content = setOrInsertField(content, "## Runtime State", "Active Unit", unit);
      // Under unit-major the Unit's stage is not Current Stage, which stays on
      // the first per-unit stage, so a new session reads where the work is here.
      content = setOrInsertField(content, "## Runtime State", "Unit Stage", slug);
      content = setOrInsertField(
        content,
        "## Runtime State",
        "Unit State",
        action === "pause" ? "paused" : "in-progress",
      );
      if (action === "pause") {
        content = setOrInsertField(content, "## Runtime State", "Unit Pause Reason", pauseReason ?? "");
        content = setOrInsertField(content, "## Runtime State", "Unit Next Action", pauseNextAction ?? "");
      } else {
        content = removeField(content, "Unit Pause Reason");
        content = removeField(content, "Unit Next Action");
      }
    }
    content = setField(content, "Last Updated", timestamp);
    writeStateFile(pd, content);
    // Under Continue automatically nobody is asked about what its last review left open: the person reads it once.
    const unsaid = action === "complete" ? keepLeftOpenLine(pd, content, stage, [unit], stateSessionOverride ?? null) : [];
    printLine(JSON.stringify({
      emitted: eventType,
      stage: slug,
      unit,
      timestamp,
      ...(waveMode ? { wave: true } : {}),
      ...(unsaid.length > 0 ? { change_notices: unsaid } : {}),
    }));
  });
}

function validateStateLineValue(label: string, value: string | undefined): void {
  if (value !== undefined && hasUnsafeSingleLineCharacter(value)) {
    error(`${label} must be printable text on one physical line.`);
  }
}

function requireEngineRoutedUnit(
  routed: EngineUnitDirective,
  stage: string,
  unit: string,
): void {
  if (!routesUnitStep(routed, stage, unit)) {
    const expected =
      routed.kind === "run-stage" &&
      typeof routed.stage === "string" &&
      typeof routed.unit === "string"
        ? `"${routed.stage}"/"${routed.unit}"`
        : `a ${String(routed.kind ?? "non-run-stage")} directive`;
    error(
      `Refusing to start unit "${unit}" for "${stage}": the engine currently routes ${expected}. ` +
        `Run the exact directive.stage/directive.unit pair returned by ${aidlcToolInvocation("orchestrate")} next.`,
    );
  }
}

function requireEngineRoutedWaveUnit(
  pd: string,
  stage: string,
  unit: string,
): void {
  const executable = compiledExecutable();
  let subargs = ["next", "--project-dir", pd];
  let directive: unknown = null;
  for (let attempts = 0; attempts < 1_000; attempts++) {
    const command = executable
      ? [executable, "engine", "orchestrate", ...subargs]
      : [
          process.execPath,
          ...bunLaunchFlags(), fileURLToPath(new URL("./aidlc-orchestrate.ts", import.meta.url)),
          ...subargs,
        ];
    const result = spawnSync(command[0], command.slice(1), {
      cwd: pd,
      encoding: "utf-8",
        env: hookChildEnv(pd, stateSessionOverride, {
          AIDLC_PROJECT_DIR: pd,
          [ROUTE_CHECK_ENV]: "1",
        }),
      timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    if (result.status !== 0) {
      error(
        `Refusing wave completion for unit "${unit}" of "${stage}": the orchestration ` +
          `engine could not resolve the current wave${engineRouteCheckFailure(result, DEFAULT_SUBPROCESS_TIMEOUT_MS)}`,
      );
    }
    try {
      directive = JSON.parse((result.stdout ?? "").trim());
    } catch {
      error(
        `Refusing wave completion for unit "${unit}" of "${stage}": the orchestration ` +
          "engine returned an unparseable directive.",
      );
    }
    const transport =
      directive !== null && typeof directive === "object"
        ? directive as { kind?: unknown; receipt?: unknown }
        : {};
    if (transport.kind !== "load-steering") break;
    if (
      typeof transport.receipt !== "string" ||
      transport.receipt.length === 0
    ) {
      error(
        `Refusing wave completion for unit "${unit}" of "${stage}": the engine's ` +
          "rules part did not include its receipt.",
      );
    }
    subargs = ["continue", transport.receipt, "--project-dir", pd];
  }

  const routed =
    directive !== null && typeof directive === "object"
      ? directive as {
          kind?: unknown;
          stage?: unknown;
          wave?: {
            entries?: Array<{
              unit?: unknown;
              build_required?: unknown;
              completion_required?: unknown;
              review_state?: unknown;
            }>;
          };
        }
      : {};
  const entry = routed.wave?.entries?.find((candidate) => candidate.unit === unit);
  const reviewSettled =
    entry?.review_state === "READY" ||
    entry?.review_state === "NOT-READY" ||
    entry?.review_state === "not-required";
  if (
    routed.kind !== "run-stage" ||
    routed.stage !== stage ||
    !entry ||
    entry.build_required !== false ||
    entry.completion_required !== true ||
    !reviewSettled
  ) {
    error(
      `Refusing wave completion for unit "${unit}" of "${stage}": the engine does ` +
        "not currently expose that entry as build-complete, review-settled, and awaiting its completion receipt.",
    );
  }
}

// The unit's missing REQUIRED artifacts (kind-filtered like the engine's
// unitCovered): resolved under <record>/construction/<unit>/<slug>/<name>.md.
// Returns [] when everything applicable exists. Kind filtering reads the
// bolt_dag the same way the engine does; with no readable dag the FULL
// required list applies (fail strict, like unitCovered's kinds=null path).
function missingUnitArtifacts(
  pd: string,
  stage: { slug: string; produces?: string[]; produces_kinds?: Record<string, string[]> },
  unit: string,
): string[] {
  const rec = recordDir(pd);
  if (rec === null) return stage.produces ?? ["<no record dir>"];
  let required = stage.produces ?? [];
  if (stage.produces_kinds !== undefined) {
    const resolution = resolveBoltDag(pd);
    if (resolution.state === "ok" && resolution.unitKinds !== null) {
      required = filterProducesByKind(
        stage.produces_kinds,
        required,
        resolution.unitKinds.get(unit) ?? null,
      );
    }
  }
  const missing: string[] = [];
  for (const name of required) {
    const p = join(rec, "construction", unit, stage.slug, artifactFilename(name));
    if (!isRegularFile(p)) missing.push(name);
  }
  return missing;
}

function handleCheckbox(args: string[]): void {
  if (args.length < 1) error("Usage: aidlc-state.ts checkbox <slug=state> ...");
  const pd = resolveProjectDir(projectDir);

  // Parse + validate args BEFORE taking the lock — pure input checks that
  // touch no shared state, so they fail fast without holding the lock.
  const changes: Array<{ slug: string; state: CheckboxState }> = [];
  for (const pair of args) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) error(`Invalid slug=state pair: ${pair}`);
    const slug = pair.slice(0, eqIdx);
    const stateStr = pair.slice(eqIdx + 1);
    if (!isCheckboxState(stateStr)) {
      error(`Invalid state: ${stateStr}. Valid: ${VALID_CHECKBOX_STATES.join(", ")}`);
    }
    changes.push({ slug, state: stateStr });
  }

  // C2b lost-update safety: read→apply→count→write under one lock so the
  // Completed counter resync sees a consistent snapshot (a concurrent checkbox
  // flip between our read and write would otherwise desync the count).
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  for (const { slug, state } of changes) {
    content = setCheckbox(withStageProgressRow(content, slug), slug, state);
  }

  // Sync Completed counter to actual [x] count
  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));

  writeStateFile(pd, content);
  printLine(JSON.stringify({ updated: true, checkboxes: changes.length, completed_count: completedCount }));
  });
}

function handleCount(args: string[]): void {
  if (args.length < 1) error("Usage: aidlc-state.ts count <state>");
  const stateStr = args[0];
  if (!isCheckboxState(stateStr)) {
    error(`Invalid state: ${stateStr}. Valid: ${VALID_CHECKBOX_STATES.join(", ")}`);
  }
  const pd = resolveProjectDir(projectDir);
  const content = readStateFile(pd);
  printLine(countCheckboxes(content, stateStr));
}

// --- Stage-completion artifact guard (issue #366) ---------------------------
//
// The state machine's transitions were purely ceremonial: approve/advance
// marked a stage [x] without verifying ANY work landed on disk, so an agent
// could rubber-stamp all 34 stages (gate-start->approve, or pure advance) with
// zero artifacts. This guard makes a forward stage-completion CONTINGENT on
// evidence of work - the same principle the swarm referee already applies at
// the merge gate (aidlc-swarm.ts finalize is authoritative, so a red unit
// cannot merge even if the conductor lies).
//
// It lives in aidlc-state.ts because that is the ONE seam every transition
// passes through: the issue's repro calls `aidlc-state.ts approve/advance`
// directly, so a guard only in orchestrate's `report` dispatcher is bypassable.
//
// V2 PATH RE-AUTHOR (workspace refactor #429): the flat `aidlc-docs/<phase>/<slug>/`
// layout is gone - a stage's produces[] artifacts now live under the ACTIVE
// intent's per-intent record dir (`aidlc/spaces/<space>/intents/<slug>-<id8>/
// <phase>/<stage>/`), per-unit Construction artifacts under that record's
// `construction/<unit>/<stage>/`, and codekb stages (reverse-engineering) under
// the space-level `aidlc/spaces/<space>/codekb/<repo>/`. This guard resolves
// against those live seams (recordDir / codekbDir), mirroring
// resolveArtifactPath in aidlc-orchestrate.ts so the two cannot drift on shape.
//
// Two layers:
//   1. produces-existence - a stage that declares produces[] must have at least
//      one of them on disk. Empty-produces stages (init phase) are exempt.
//   2. workspace_requires - a code-producing stage (frontmatter flag) must also
//      have a real file OUTSIDE the aidlc/ workspace tree and the harness dir.
//      Catches the code-generation case where only the two markdown produces[]
//      docs were written but no actual source code (issue #366 Update 2).
//
// Bypass: AIDLC_SKIP_ARTIFACT_GUARD=1 (env, set by the test runner for synthetic
// tiers that drive transitions against bare fixtures).
// (KNOWN_CODEKB_STAGES is declared at module top alongside HARNESS_DOC_DIRS to
// dodge the TDZ - the dispatch that calls this guard runs at module load.)

function artifactGuardDisabled(pd: string): boolean {
  return resolveProjectFlag("AIDLC_SKIP_ARTIFACT_GUARD", process.env, pd) === "1";
}

// Whether a pending recovery request (the one pass a change after a review
// gets) is still owed. Under a Guard Policy that accepts changes the change
// was recorded and said once instead, so nothing is owed: `unit complete` and
// the stage's gate read this one rule, and a team-locked strict resolves strict.
function recoveryReviewOwed(pd: string, content: string, pending: { recovery: boolean } | null | undefined): boolean {
  return pending?.recovery === true && !guardPolicyAcceptsChanges(pd, content);
}

// The Unit's review request that is open with no verdict in this attempt, or
// null. A request whose outputs changed since it was made is requested again
// at its own pass (requestAgain); a current one takes its verdict or a retry.
// A verdict the record could not verify is a verdict (the gate's retry owns
// it), and a recovery request is owed only as recoveryReviewOwed says.
function openUnitReview(
  pd: string,
  content: string,
  stage: Parameters<typeof freshReviewReceipts>[2],
  unit: string,
): { reviewer: string; iteration: number; requestAgain: boolean } | null {
  if (!stage.reviewer) return null;
  const reviewClass = resolveReviewClass(
    stage.review_class ?? "adversarial",
    getField(content, "Scope") ?? "",
    content,
  );
  if (reviewClass === "none") return null;
  const receipts = freshReviewReceipts(pd, content, stage, { reviewClass });
  const pending = receipts.unitPending.get(unit);
  if (
    pending === undefined ||
    receipts.awaitingVerdict?.has(unit) !== true ||
    pending.verificationFailed === true ||
    (pending.recovery && !recoveryReviewOwed(pd, content, pending))
  ) {
    return null;
  }
  return {
    reviewer: stage.reviewer,
    iteration: pending.iteration,
    requestAgain: pending.state === "outstanding",
  };
}

// Mirrors both aidlc-orchestrate.ts isAutonomousSwarmCandidate and the
// unit-major suppression at eligibleAutonomousSwarmBatches. Under unit-major
// the WALK owns per-unit work inline and needs the interactive lifecycle
// ledger, so its `unit start` must not be refused as swarm-owned. A missing
// scope fails closed for a subagent stage: without it, this tool cannot prove
// that the stage is the non-swarm skeleton gate.
function autonomousSwarmOwnsStage(
  stage: { slug: string; phase: string; for_each?: string; mode?: string },
  stateContent: string,
  pd: string,
): boolean {
  if (stage.phase !== "construction") return false;
  if (stage.for_each !== "unit-of-work" || stage.mode !== "subagent") return false;
  if (!isConstructionSwarmEnabled(stateContent)) return false;
  if (getField(stateContent, "Construction Iteration")?.trim() === "unit-major") {
    return false;
  }
  const scope = getField(stateContent, "Scope");
  if (!scope) return true;
  if (usesStageLevelPerUnitArtifacts(scope, stateContent)) return false;
  if (getField(stateContent, "Construction Checkpoints") === "enabled") {
    if (constructionSkeletonOn(stateContent)) {
      const dag = resolveBoltDag(pd);
      return dag.state === "ok" && dag.units.length > 0 &&
        approvedConstructionUnits(pd, stateContent).has(dag.batches.flat()[0]);
    }
    return true;
  }
  const first = firstPlannedStageOfPhase("construction", scope, stateContent);
  return first === null || first.slug !== stage.slug;
}

// Settled-autonomous-swarm exemption, mirroring isSettledAutonomousSwarm in
// aidlc-orchestrate.ts (the report path's disk-backed-guard exemption). Finalize
// copies reviewed per-unit record artifacts into main, but the current-attempt
// convergence plus source-merge ledger remains the authoritative complete-set
// signal and avoids reconstructing a cross-Unit verdict from file presence. The
// exemption is granted only when EVERY unit of a valid DAG has a convergence
// row from the CURRENT stage attempt (rows before the latest main-workflow
// STAGE_STARTED for this slug are a prior run's). Anything ambiguous - not the
// swarm build stage, autonomy not granted, DAG absent/malformed, any
// unconverged unit - fails closed and leaves the guard exactly as strict as
// before. Duplicated rather than imported: state.ts is the dependency floor
// (orchestrate imports nothing from it and it must not import orchestrate).
function isSettledSwarmForArtifactGuard(
  pd: string,
  stage: { slug: string; phase: string; for_each?: string; mode?: string },
  stateContent: string,
  action: ReviewerPreconditionAction = "complete",
): boolean {
  if (getField(stateContent, "Construction Iteration")?.trim() === "unit-major") {
    return false;
  }
  if (!isAutonomousSwarmStage(pd, stateContent, stage)) return false;
  const units = currentAttemptSwarmUnits(pd, stage.slug, action);
  if (units === null || units.length === 0) return false;
  // Shared attempt-scoped read (aidlc-lib.ts): a row counts only when its
  // Stage names this slug AND its Run floor equals the current attempt's
  // floor, so stale-attempt and cross-stage rows never satisfy the guard.
  const converged = swarmConvergedUnits(pd, stage.slug);
  return units.every((unit) => converged.has(unit));
}

function settledSwarmForArtifactGuardOrError(
  pd: string,
  stage: { slug: string; phase: string; for_each?: string; mode?: string },
  stateContent: string,
  action: ReviewerPreconditionAction,
): boolean {
  try {
    return isSettledSwarmForArtifactGuard(pd, stage, stateContent, action);
  } catch (e) {
    // A refusal the probe itself raised (a structural problem it named, or a
    // guard it hit) is the answer, not an unexpected failure to wrap.
    if (e instanceof StateCommandError || e instanceof StateGuardRefusalError) {
      throw e;
    }
    error(
      `${reviewerPreconditionPrefix(stage.slug, action)}: the settled-swarm probe failed unexpectedly ` +
        `(${errorMessage(e)}). Restore readable state, audit, and Unit DAG evidence before retrying.`,
    );
  }
}

function currentAttemptSwarmUnits(
  pd: string,
  stageSlug: string,
  action: ReviewerPreconditionAction,
): string[] | null {
  const obligations = currentSwarmAttemptObligations(pd, stageSlug);
  if (obligations.state === "invalid") {
    error(
      `${reviewerPreconditionPrefix(stageSlug, action)}: current swarm Unit obligations are invalid ` +
        `(${obligations.reason}). Restore unit-of-work-dependency.md or restart the stage attempt.`,
    );
  }
  const resolution = resolveBoltDag(pd);
  if (obligations.state === "none") {
    return resolution.state === "ok" ? resolution.units : null;
  }
  if (resolution.state !== "ok") {
    error(
      `${reviewerPreconditionPrefix(stageSlug, action)}: the current Unit DAG cannot be compared with ` +
        `the attempt-bound Unit obligations. Restore unit-of-work-dependency.md or restart the stage attempt.`,
    );
  }
  const live = new Set(resolution.units);
  const missing = [...obligations.units].filter((unit) => !live.has(unit)).sort();
  const added = resolution.units
    .filter((unit) => !obligations.units.has(unit))
    .sort();
  if (missing.length > 0 || added.length > 0) {
    const detail = [
      missing.length > 0 ? `missing attempt Units: ${missing.join(", ")}` : "",
      added.length > 0 ? `added Units: ${added.join(", ")}` : "",
    ].filter(Boolean).join("; ");
    error(
      `${reviewerPreconditionPrefix(stageSlug, action)}: the Unit DAG changed during the current swarm attempt ` +
        `(${detail}). Restore unit-of-work-dependency.md to the attempt-bound Unit set or restart the stage attempt.`,
    );
  }
  return [...obligations.units];
}

// The walking skeleton is built on the main checkout and approved at its own
// checkpoint before the swarm starts, and the swarm leaves it out of its
// batches, as it does a Unit the person skipped: no Bolt merge ever lands it,
// so its approval is its authority and it owes no merge. A Unit a current
// swarm batch started or converged still owes one, approved or not. Unreadable
// evidence exempts nothing.
function unitsOwingNoSwarmMerge(pd: string, slug: string): Set<string> {
  try {
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(pd, undefined, undefined, unreadable);
    const floor = latestMainWorkflowStageRunFloorForProject(pd, slug, false, undefined, rows);
    if (unreadable.length > 0 || floor.startsWith("AMBIGUOUS:")) return new Set();
    const built = new Set<string>();
    for (const row of rows) {
      if (auditBlockField(row.block, "Stage") !== slug || auditBlockField(row.block, "Run floor") !== floor) continue;
      const names = row.event === "SWARM_STARTED" ? auditBlockField(row.block, "Unit names")
        : row.event === "SWARM_UNIT_CONVERGED" ? auditBlockField(row.block, "Unit name")
        : null;
      for (const unit of (names ?? "").split(",")) if (unit.trim()) built.add(unit.trim());
    }
    return new Set([...approvedConstructionUnits(pd, readStateFile(pd))].filter((unit) => !built.has(unit)));
  } catch {
    return new Set();
  }
}

function verifySettledSwarmSourceBinding(
  pd: string,
  stage: { slug: string; workspace_requires?: boolean },
  action: ReviewerPreconditionAction,
): void {
  if (
    stage.workspace_requires !== true ||
    process.env.AIDLC_SKIP_SOURCE_FRESHNESS === "1"
  ) {
    return;
  }
  const units = currentAttemptSwarmUnits(pd, stage.slug, action);
  if (units === null) {
    error(
      `${reviewerPreconditionPrefix(stage.slug, action)}: its settled swarm Unit obligations cannot be resolved for the current attempt.`,
    );
  }
  const exempt = unitsOwingNoSwarmMerge(pd, stage.slug);
  const owed = units.filter((unit) => !exempt.has(unit));
  if (owed.length === 0) return;
  const chain = currentSwarmSourceMergeChain(pd, stage.slug);
  if (chain.state === "none") {
    error(
      `Refusing to complete "${stage.slug}": every Bolt converged, but no current-attempt post-merge main-checkout source binding exists. Merge each reviewed source commit before approval.`,
    );
  }
  if (chain.state === "invalid") {
    error(
      `Refusing to complete "${stage.slug}": its post-merge main-checkout source binding chain is invalid (${chain.reason}). Re-run the affected source merge or restart the Bolt attempt.`,
    );
  }
  const missing = owed.filter((unit) => !chain.units.has(unit));
  if (missing.length > 0) {
    error(
      `Refusing to complete "${stage.slug}": ${missing.length} converged unit(s) have no current-attempt post-merge source binding (${missing.join(", ")}). Merge every reviewed source commit before approval.`,
    );
  }
  const current = workspaceSourceState(pd);
  // An AI-DLC update the person took after the last merge, or a file Git
  // ignores written since (a dev server's log), is nobody's source
  // (aidlc-swarm-source.ts).
  const changed = current === null || sameWorkspaceSource(chain.fingerprint, current.fingerprint)
    ? []
    : swarmSourceChangedSince(pd, stage.slug, chain, current);
  const moved = changed?.length !== 0;
  const unlisted = changed === null ? landingListUncheckedLine(pd, stage.slug, chain) : null;
  if (moved && current !== null && (unlisted !== null || guardPolicyAcceptsChanges(pd))) {
    // Kept under relaxed or off: edits made after the last merge stay, once
    // recorded. So, under every policy, does a checkout this machine cannot
    // compare, the last landing's list not being here: recorded as not checked,
    // as the stage-start record's row is, so a file Git ignores that moves
    // before the approval does not say it again.
    if (changeControlPreflight) return;
    const notices = recordAcceptedChanges(pd, [{
      checkpoint: "swarm-batch", stage: stage.slug, unit: null, changed: null,
      recorded: chain.fingerprint, current: unlisted === null ? current.fingerprint : "(not checked)",
      notice: unlisted ?? "Files in the main checkout changed after the last unit was merged. Kept them.",
    }]);
    if (notices.length > 0) printLine(JSON.stringify({ change_notices: notices }));
    return;
  }
  // Under strict, files the person asked to change (swarm allow-change) stay
  // too, recorded with the message they asked in; that step already told them.
  const asked = mainCheckoutChangeAllowed(pd, changed);
  if (moved && current !== null && asked !== null) {
    if (changeControlPreflight) return;
    recordAcceptedChanges(pd, [{
      checkpoint: "swarm-batch", stage: stage.slug, unit: null, changed,
      recorded: chain.fingerprint, current: current.fingerprint,
      notice: "Files in the main checkout changed after the last unit was merged, as you asked. Kept them.",
      messageIds: asked,
    }]);
    return;
  }
  if (current === null || moved) {
    const undo = "Revert the unreviewed edit or restart and re-review the affected Bolt.";
    error(
      `Refusing to complete "${stage.slug}": the main checkout source no longer matches the final reviewed swarm merge ` +
        (changed && changed.length > 0
          ? `(${renderChangedPaths(changed)}). ${mainCheckoutChangeStep(pd, changed, undo, "run the same command again")}`
          : `(source-fingerprint mismatch). ${undo}`),
    );
  }
}

function priorAcceptedSourceFields(
  pd: string,
  stage: { slug: string; workspace_requires?: boolean },
): Record<string, string> {
  if (stage.workspace_requires !== true) return {};
  const chain = currentSwarmSourceMergeChain(pd, stage.slug);
  // The listing the last landing kept goes with it, so the next attempt's
  // first landing can tell an AI-DLC update from a change to source.
  return chain.state === "ready"
    ? {
        "Prior Accepted Source Fingerprint": chain.fingerprint,
        ...(chain.listing === undefined ? {} : { "Prior Accepted Source Listing": chain.listing }),
      }
    : {};
}

// Deterministic off-switch for the approve-time gate-revision backstop (mirrors
// artifactGuardDisabled above). The suite sets this globally so no existing
// approve/reject test changes behaviour; the dedicated backstop test clears it
// to exercise the real reconciliation.
function revisionBackstopDisabled(): boolean {
  return resolveProjectFlag("AIDLC_SKIP_REVISION_BACKSTOP") === "1";
}

// Resolve the directories a stage's produces[] artifacts would live under,
// mirroring aidlc-orchestrate.ts's resolveArtifactPath against the v2 per-intent
// seams. Three placement classes:
//   - codekb (reverse-engineering): the produces live DIRECTLY under each
//     registered repo dir beneath the space-level codekb root (no <slug> subdir
//     - see the codekb arm of resolveArtifactPath).
//   - per-unit Construction (for_each: unit-of-work): the {unit} segment is
//     unknown at approve/advance time, so we glob every
//     <record>/construction/<unit>/<slug>/ instead of resolving one.
//   - everything else: <record>/<phase>/<slug>/.
// Returns [] when no active intent record resolves (recordDir null) - a stage
// that declares produces then vacuously fails the existence check, which is the
// correct refusal (there is no record to have written them to).
function producesDirsForStage(
  pd: string,
  stage: { slug: string; phase: string; for_each?: string }
): string[] {
  if (KNOWN_CODEKB_STAGES.has(stage.slug)) {
    return codekbStageRepos(pd).map((repo) => codekbDir(pd, repo));
  }
  const rec = recordDir(pd);
  if (rec === null) return [];
  const perUnit = stage.for_each === "unit-of-work";
  if (perUnit) {
    const stateContent = readStateFile(pd);
    const scope = getField(stateContent, "Scope");
    if (usesStageLevelPerUnitArtifacts(scope, stateContent)) {
      return [join(rec, "construction", stage.slug)];
    }
    const ctorRoot = join(rec, "construction");
    if (!existsSync(ctorRoot)) return [];
    const dirs: string[] = [];
    for (const unit of readdirSync(ctorRoot)) {
      const d = join(ctorRoot, unit, stage.slug);
      if (existsSync(d)) dirs.push(d);
    }
    return dirs;
  }
  return [join(rec, stage.phase, stage.slug)];
}

// True when at least one declared produces[] artifact exists on disk under the
// stage's resolved directory. A stage with empty produces[] vacuously passes.
//
// Unit-kind all-vacuous exemption: a per-unit stage carrying a produces_kinds
// map can legitimately owe ZERO artifacts across ALL units (e.g. a workflow of
// only packaging units on functional-design). No unit ever wrote a per-unit
// dir, so the ANY-exists glob below is empty and would refuse the approval the
// engine just presented. When a bolt_dag with unit kinds exists AND every unit
// in the dag filters to an empty required set, return true (the stage does not
// apply to any unit). Any unit owing any artifact leaves the ANY-exists check
// exactly as strict as today.
function producesArtifactsExist(
  pd: string,
  stage: { slug: string; phase: string; for_each?: string; produces?: string[]; produces_kinds?: Record<string, string[]> }
): boolean {
  const produces = stage.produces ?? [];
  if (produces.length === 0) return true; // nothing declared -> nothing to verify
  if (stage.for_each === "unit-of-work" && stage.produces_kinds !== undefined) {
    const stateContent = readStateFile(pd);
    const scope = getField(stateContent, "Scope");
    if (!usesStageLevelPerUnitArtifacts(scope, stateContent)) {
      const resolution = resolveBoltDag(pd);
      if (resolution.state === "ok" && resolution.unitKinds !== null) {
        const allVacuous = resolution.units.every(
          (u) =>
            filterProducesByKind(
              stage.produces_kinds,
              produces,
              resolution.unitKinds?.get(u) ?? null,
            ).length === 0,
        );
        if (allVacuous) return true;
      }
    }
  }
  if (KNOWN_CODEKB_STAGES.has(stage.slug)) return missingCodekbArtifacts(pd, stage).length === 0;
  const dirs = producesDirsForStage(pd, stage);
  for (const dir of dirs) {
    for (const name of produces) {
      if (isRegularFile(join(dir, artifactFilename(name)))) return true;
    }
  }
  return false;
}

interface SensorFireVerdict {
  fire_id: string;
  sensor_id: string;
  stage: string;
  output_path: string;
  result: "passed" | "failed" | "could-not-run" | "budget-override";
  detail_path: string | null;
  note?: string;
}

interface BlockingSensorIssue {
  sensorId: string;
  outputPath: string;
  detailPath: string | null;
  reason: string;
}

interface GateSensorEvaluation {
  issues: BlockingSensorIssue[];
  fingerprints: Map<string, string>;
  // The fires whose verdict reported findings (a detail file), advisory or not.
  failedFires: string[];
}

// A fire of chosen gate checks on chosen outputs, each row naming the Unit when
// one is given (completionChecksStep).
interface GateSensorChoice {
  sensorIds: ReadonlySet<string>;
  paths: string[];
  unit: string | null;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Whether a canonical path lies inside one of a stage's canonical produce
// folders. A stage's files sit directly in their folder, so that folder is
// looked up first and every folder is compared only on a miss: a codekb stage
// has one folder per repository, and comparing each of its files with every
// folder grew with the square of their count.
export function withinProduceRoots(roots: readonly string[]): (canonical: string) => boolean {
  const own = new Set(roots);
  return (canonical) => own.has(dirname(canonical)) || roots.some((root) => pathIsWithin(root, canonical));
}

// Resolve every existing declared deliverable, reusing the same stage directory
// placement as producesArtifactsExist. --artifacts may name resolved paths or
// filenames; it supplements the graph walk for optional/custom emitters but
// cannot introduce an undeclared deliverable or escape a canonical produce dir.
function existingDeclaredArtifactPaths(
  pd: string,
  stage: {
    slug: string;
    phase: string;
    for_each?: string;
    produces?: string[];
    optional_produces?: string[];
  },
  artifacts?: string,
): string[] {
  const names = [
    ...(stage.produces ?? []),
    ...(stage.optional_produces ?? []),
  ];
  const declaredFilenames = new Set(names.map(artifactFilename));
  const dirs = producesDirsForStage(pd, stage);
  const projectRoot = realpathSync(pd);
  const roots = dirs.flatMap((dir) => {
    if (!existsSync(dir)) return [];
    let canonical: string;
    try {
      canonical = realpathSync(dir);
      if (!statSync(canonical).isDirectory()) return [];
    } catch {
      return [];
    }
    if (!pathIsWithin(projectRoot, canonical)) {
      error(
        `Refusing gate sensor dispatch for "${stage.slug}": resolved produce directory ` +
          `"${dir}" escapes the project root after canonicalization.`,
      );
    }
    return [canonical];
  });
  const withinRoots = withinProduceRoots(roots);
  const found = new Set<string>();
  const addIfDeclaredFile = (candidate: string): void => {
    if (!declaredFilenames.has(basename(candidate)) || !existsSync(candidate)) {
      return;
    }
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
      if (!statSync(canonical).isFile()) return;
    } catch {
      return;
    }
    if (!withinRoots(canonical)) {
      error(
        `Refusing gate sensor artifact "${candidate}" for "${stage.slug}": ` +
          "the canonical path is outside the stage's resolved produce directories.",
      );
    }
    found.add(canonical);
  };

  for (const dir of dirs) {
    for (const filename of declaredFilenames) {
      addIfDeclaredFile(join(dir, filename));
    }
  }

  for (const token of (artifacts ?? "").split(",")) {
    const value = token.trim();
    if (!value) continue;
    const variants = declaredFilenames.has(basename(value))
      ? [value]
      : [value, artifactFilename(value)];
    for (const variant of variants) {
      if (
        isAbsolute(variant) ||
        variant.includes("/") ||
        variant.includes("\\")
      ) {
        addIfDeclaredFile(
          isAbsolute(variant) ? variant : resolvePath(pd, variant),
        );
      }
      for (const dir of dirs) addIfDeclaredFile(join(dir, variant));
    }
  }

  return [...found];
}

function parseSensorFireVerdict(stdout: string): SensorFireVerdict | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i]) as Partial<SensorFireVerdict>;
      if (
        typeof value.fire_id === "string" &&
        typeof value.sensor_id === "string" &&
        typeof value.stage === "string" &&
        typeof value.output_path === "string" &&
        (value.result === "passed" ||
          value.result === "failed" ||
          value.result === "could-not-run" ||
          value.result === "budget-override") &&
        (value.detail_path === null || typeof value.detail_path === "string") &&
        (value.note === undefined || typeof value.note === "string")
      ) {
        return value as SensorFireVerdict;
      }
    } catch {
      // Keep scanning in case a wrapper wrote a banner before the JSON verdict.
    }
  }
  return null;
}

function gateSensorDispatchTimeoutMs(): number | undefined {
  const raw = process.env.AIDLC_GATE_SENSOR_DISPATCH_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function gateSensorMatchesOutput(
  sensor: NonNullable<
    NonNullable<ReturnType<typeof findStageBySlug>>["sensors_applicable"]
  >[number],
  outputPath: string,
): boolean {
  return sensor.matches === undefined || sensorMatchesPath(sensor.matches, outputPath);
}

// One fire of a gate sensor: the output it is fired on, and every output its
// evaluation reads (a blocking binding fingerprints that set). A path-set fire
// hands its covered outputs to the dispatcher on stdin.
interface GateSensorFire {
  outputPath: string;
  covered: string[];
  pathSet: boolean;
}

// The fires the gate makes for a sensor. At a codekb stage the outputs span one
// folder per repository, so a sensor that takes a path set (PATH_SET_SENSOR_IDS)
// fires once for the stage over every repository's files. Otherwise a
// stage-wide sensor evaluates every deliverable in the folder of the file it is
// given, so it fires once per folder (each Unit's folder at a per-Unit stage);
// any other sensor fires on each deliverable its matches glob accepts. A
// grouped fire is made on its first markdown deliverable that is not a
// questions or timestamp file.
function gateSensorOutputs(
  sensor: NonNullable<
    NonNullable<ReturnType<typeof findStageBySlug>>["sensors_applicable"]
  >[number],
  paths: string[],
  stageSlug: string,
): GateSensorFire[] {
  const matching = paths.filter((path) => gateSensorMatchesOutput(sensor, path));
  const isDocument = (path: string): boolean =>
    path.endsWith(".md") && templateEligibleArtifacts([basename(path, ".md")]).length === 1;
  if (KNOWN_CODEKB_STAGES.has(stageSlug) && PATH_SET_SENSOR_IDS.has(sensor.id)) {
    if (matching.length === 0) return [];
    return [{ outputPath: matching.find(isDocument) ?? matching[0], covered: matching, pathSet: true }];
  }
  if (!STAGE_WIDE_SENSOR_IDS.has(sensor.id)) {
    return matching.map((path) => ({ outputPath: path, covered: [path], pathSet: false }));
  }
  const byFolder = new Map<string, GateSensorFire>();
  for (const path of matching) {
    const fire = byFolder.get(dirname(path));
    if (fire === undefined) {
      byFolder.set(dirname(path), { outputPath: path, covered: [path], pathSet: false });
      continue;
    }
    fire.covered.push(path);
    if (!isDocument(fire.outputPath) && isDocument(path)) fire.outputPath = path;
  }
  return [...byFolder.values()];
}

function artifactFingerprint(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

// A person answers every team Unit gate and every gate outside a Construction
// autonomy grant. The gate the grant answers (the engine approves it itself,
// isAutonomousConstructionGate) has no reader for advisory sensor evidence.
function personAnswersGate(
  pd: string,
  stateContent: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  teamGate: ReturnType<typeof teamGateContext>,
): boolean {
  return teamGate !== null || !isAutonomousConstructionGate(stateContent, stage, pd);
}

function fireGateSensors(
  pd: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  stateContent: string,
  artifacts?: string,
  personAnswers = true,
  choice?: GateSensorChoice,
): GateSensorEvaluation {
  const issues: BlockingSensorIssue[] = [];
  const fingerprints = new Map<string, string>();
  const failedFires: string[] = [];
  if (
    resolveCeremony("sensors", getField(stateContent, "Scope"), stateContent).value === "off"
  ) return { issues, fingerprints, failedFires };
  const paths = choice?.paths ?? existingDeclaredArtifactPaths(pd, stage, artifacts);
  if (paths.length === 0) return { issues, fingerprints, failedFires };

  // Advisory gate sensors are evidence for whoever answers the gate. When no
  // person will, only the blocking sensors, which halt an unattended run, fire:
  // a check nobody reads costs the gate its time and the audit its signal.
  const sensors = (stage.sensors_applicable ?? []).filter((sensor) =>
    sensor.fire_on === "gate" && (personAnswers || sensor.default_severity === "blocking") &&
    (choice === undefined || choice.sensorIds.has(sensor.id))
  );
  for (const sensor of sensors) {
    if (sensor.default_severity !== "blocking") continue;
    for (const outputPath of paths) {
      if (!gateSensorMatchesOutput(sensor, outputPath) || fingerprints.has(outputPath)) {
        continue;
      }
      const fingerprint = artifactFingerprint(outputPath);
      if (fingerprint === null) {
        issues.push({
          sensorId: sensor.id,
          outputPath,
          detailPath: null,
          reason: "artifact became unreadable before sensor dispatch",
        });
        continue;
      }
      fingerprints.set(outputPath, fingerprint);
    }
  }

  const executable = compiledExecutable();
  const sensorTool = fileURLToPath(new URL("./aidlc-sensor.ts", import.meta.url));
  // A blocking binding holds every output its fire reads to the bytes
  // fingerprinted above, before and after the fire; the first that differs is named.
  const changedOutput = (covered: string[]): string | null =>
    covered.find((path) => {
      const expected = fingerprints.get(path);
      return expected === undefined || artifactFingerprint(path) !== expected;
    }) ?? null;
  for (const sensor of sensors) {
    for (const fire of gateSensorOutputs(sensor, paths, stage.slug)) {
      const { outputPath } = fire;
      const changedBefore = sensor.default_severity === "blocking" ? changedOutput(fire.covered) : null;
      if (changedBefore !== null) {
        issues.push({
          sensorId: sensor.id,
          outputPath: changedBefore,
          detailPath: null,
          reason: "artifact changed before sensor dispatch",
        });
        continue;
      }
      const fireId = generateFireId();
      const args = [
        "fire",
        sensor.id,
        "--stage",
        stage.slug,
        "--output-path",
        outputPath,
        "--fire-id",
        fireId,
        ...(choice?.unit ? ["--unit", choice.unit] : []),
        ...(fire.pathSet ? ["--paths-stdin", "json"] : []),
      ];
      const command = executable
        ? [executable, "engine", "sensor", ...args]
        : [process.execPath, ...bunLaunchFlags(), sensorTool, ...args];
      const startedAt = Date.now();
      const result = spawnSync(command[0], command.slice(1), {
        cwd: pd,
        encoding: "utf-8",
        timeout: gateSensorDispatchTimeoutMs(),
        env: {
          ...process.env,
          AIDLC_PROJECT_DIR: pd,
          CLAUDE_PROJECT_DIR: pd,
        },
        ...(fire.pathSet ? { input: JSON.stringify(fire.covered) } : {}),
      });
      // A fire that gave no verdict is recorded whatever the check's severity,
      // so the gate says it could not run; a blocking one still refuses below.
      const outcome = unfinishedFire(result, parseSensorFireVerdict(result.stdout ?? ""));
      if (outcome.unfinished !== null) {
        try {
          recordUnfinishedFire(pd, {
            fireId,
            sensorId: sensor.id,
            stageSlug: stage.slug,
            unit: choice?.unit ?? null,
            outputPath,
            durationMs: Date.now() - startedAt,
            note: outcome.unfinished.note,
          });
        } catch (error) {
          recordHookDrop(pd, "gate-sensors", `sensor ${sensor.id} at ${stage.slug} (Fire id ${fireId}) ${outcome.unfinished.reason}; its could-not-run row was not written: ${errorMessage(error)}`);
        }
      }
      if (sensor.default_severity !== "blocking") {
        const { verdict } = outcome;
        if (verdict?.result === "failed" && verdict.detail_path !== null) failedFires.push(verdict.fire_id);
        continue;
      }
      const changedDuring = changedOutput(fire.covered);
      if (changedDuring !== null) {
        issues.push({
          sensorId: sensor.id,
          outputPath: changedDuring,
          detailPath: null,
          reason: "artifact changed during sensor evaluation",
        });
        continue;
      }
      if (outcome.unfinished !== null) {
        issues.push({
          sensorId: sensor.id,
          outputPath,
          detailPath: null,
          reason: outcome.unfinished.reason,
        });
        continue;
      }
      const { verdict } = outcome;
      let verdictOutputPath: string | null = null;
      try {
        verdictOutputPath = realpathSync(
          isAbsolute(verdict.output_path)
            ? verdict.output_path
            : resolvePath(pd, verdict.output_path),
        );
      } catch {
        // The exact output file is already known to exist; an unresolvable
        // verdict path is invalid evaluation evidence.
      }
      if (
        verdict.sensor_id !== sensor.id ||
        verdict.stage !== stage.slug ||
        verdictOutputPath !== outputPath
      ) {
        issues.push({
          sensorId: sensor.id,
          outputPath,
          detailPath: null,
          reason: "dispatcher verdict identity did not match the requested fire",
        });
        continue;
      }
      if (verdict.result === "failed" && verdict.detail_path !== null) {
        failedFires.push(verdict.fire_id);
        issues.push({
          sensorId: sensor.id,
          outputPath: verdict.output_path,
          detailPath: verdict.detail_path,
          reason: "reported findings",
        });
        continue;
      }
      if (verdict.result === "passed" && verdict.note === undefined) continue;
      issues.push({
        sensorId: sensor.id,
        outputPath: verdict.output_path,
        detailPath: verdict.detail_path,
        reason:
          verdict.result === "passed"
            ? verdict.note ?? "invalid passed verdict"
            : verdict.result === "could-not-run"
              ? `could not run (${verdict.note ?? "no reason recorded"})`
              : verdict.result === "budget-override"
                ? "sensor execution exceeded its budget"
                : "failed verdict omitted its detail path",
      });
    }
  }
  return { issues, fingerprints, failedFires };
}

function verifyGateSensorArtifactsUnchanged(
  slug: string,
  evaluation: GateSensorEvaluation,
): void {
  for (const [outputPath, fingerprint] of evaluation.fingerprints) {
    if (artifactFingerprint(outputPath) === fingerprint) continue;
    error(
      `Refusing to open the gate for "${slug}": blocking sensor artifact ` +
        `"${outputPath}" changed after evaluation. Retry so every blocking sensor ` +
        "checks the bytes that enter the gate.",
    );
  }
}

// Where a blocking check's refusal stands: a gate (the report retries it), or
// one Unit's checkpoint (the pick names the Unit and the checkpoint's verify
// retries it).
type BlockingCheckAt =
  | { kind: "gate"; reportResult: "awaiting-approval" | "revised" }
  | { kind: "checkpoint"; unit: string; checkpointKind: string; overrodeAt?: string };

// What the person already decided about these checks at other Units, for this
// Unit's refusal: the line said before the question when they overrode the
// same check at an earlier Unit (each Unit's latest verification decides), so
// their second answer is quick; and, when they asked at an earlier Unit to
// switch that check off, were asked once what they meant (the question offered
// the work's switch beside the check's two choices) and picked the Override for
// that Unit, the same pick for the same words here. Read from the record alone:
// the question's offered choices, the pick, and the verification that carried
// it (that one, not the Unit's latest, so an Override later undone keeps their
// answer). Only when that verification overrode every check failing here: the
// retry is this Unit's Override, which covers all of its findings, so a check
// they never overrode, failing beside one they did, gets its own question. The
// check's name in these lines is the agent's (<check>): its id is the team's
// internal name. Null when there is nothing to say.
function overrodeAtEarlierUnits(pd: string, slug: string, unit: string, kind: string, sensorIds: string[]): string | null {
  const rows = sortAttemptEvents(readAuditShardEvents(pd));
  const latest = new Map<string, string>();
  for (const row of rows) {
    if (row.event !== "CHECKPOINT_VERIFICATION_RECORDED" || auditBlockField(row.block, "Verified") !== "true") continue;
    const at = auditBlockField(row.block, "Unit");
    if (at === null || at === unit) continue;
    latest.set(at, auditBlockField(row.block, "Blocking Checks") ?? "");
  }
  const overrode = (checks: string, id: string): boolean => checks.split(",").map((entry) => entry.trim())
    .some((entry) => entry.startsWith(`${slug}:${id}@`) && entry.endsWith("=overridden"));
  // The one ask answered with the Override at another Unit: the verification that carried it, per Unit.
  const pickUnits = new Map<AuditShardEvent, string | null>();
  const questions = new Map<AuditShardEvent, AuditShardEvent>();
  const carried = new Map<string, string>();
  let stateContent: string | null = null;
  try {
    stateContent = readStateFile(pd);
  } catch {
    stateContent = null;
  }
  // Read as the verification that carried the pick reads it (blockingSensorPicks, with the state).
  for (const [pick, choice] of blockingSensorPicks(rows, slug, pickUnits, questions, stateContent)) {
    const at = pickUnits.get(pick) ?? null;
    if (choice !== BLOCKING_SENSOR_OVERRIDE_CHOICE || at === null || at === unit || carried.has(at)) continue;
    if (!optionsList(auditBlockField(questions.get(pick)?.block ?? "", "Options")).includes(SWITCH_CHECKS_OFF_CHOICE)) continue;
    const verification = rows.slice(rows.indexOf(pick) + 1).find((row) =>
      row.event === "CHECKPOINT_VERIFICATION_RECORDED" && auditBlockField(row.block, "Unit") === at &&
      auditBlockField(row.block, "Verified") === "true" && auditBlockField(row.block, "Blocking Sensor Override") === "true"
    );
    if (verification !== undefined) carried.set(at, auditBlockField(verification.block, "Blocking Checks") ?? "");
  }
  const plain = (names: string[]): string => {
    const shown = names.map(unitPlainName);
    const list = shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
    return `the ${list} Unit${shown.length > 1 ? "s" : ""}`;
  };
  const slot = (id: string): string => `(<check>: the ${checkName(id)}, named by what it checks, as you name it in the question.)`;
  const said = sensorIds.flatMap((id) => {
    const before = [...latest].filter(([, checks]) => overrode(checks, id)).map(([at]) => at);
    return before.length === 0
      ? []
      : [`Say to the person, just before the question: "You overrode the <check> for ${plain(before)}." ${slot(id)}`];
  });
  const same = [...carried].find(([, checks]) => sensorIds.every((id) => overrode(checks, id)))?.[0];
  if (same !== undefined) {
    const these = sensorIds.length === 1 ? "this check" : "these checks";
    said.push(
      `At ${plain([same])} they were asked what switching ${these} off meant and picked the Override for that Unit, ` +
        `so a request to switch ${these} off again is that same pick: run \`${aidlcToolInvocation("log")} answer ` +
        // No --message: the answer takes their reply since the question itself, as at the first Unit (an id
        // the agent had to look up put a search of the record in front of the person).
        `--stage ${slug} --unit ${shellArg(unit)} --details "${BLOCKING_SENSOR_OVERRIDE_CHOICE}"\`, ` +
        `then \`${blockingSensorOverrideVerify(unit, kind)}\`, and once that verify ` +
        `succeeds say, one line for each check: "Same as for ${plain([same])}: I've overridden the <check> for this one too." ` +
        sensorIds.map(slot).join(" "),
    );
  }
  return said.length === 0 ? null : said.join(" ");
}

// The checkpoint verify that carries the person's override at a Unit's checkpoint.
function blockingSensorOverrideVerify(unit: string, kind: string): string {
  return `${aidlcToolInvocation("bolt")} checkpoint --action verify --unit ${shellArg(unit)} --kind ${kind} ` +
    `--override-blocking-sensors --user-input "${BLOCKING_SENSOR_OVERRIDE_CHOICE}"`;
}

function enforceBlockingGateSensors(
  pd: string,
  stateContent: string,
  slug: string,
  at: BlockingCheckAt,
  issues: BlockingSensorIssue[],
  overrideRequested: boolean,
  overrideInput?: string,
): void {
  if (issues.length === 0) return;
  const sensorIds = [...new Set(issues.map((issue) => issue.sensorId))];
  const detailPaths = issues.flatMap((issue) =>
    issue.detailPath === null ? [] : [issue.detailPath]
  );
  const reasons = issues.map(
    (issue) => `${issue.sensorId}@${issue.outputPath}: ${issue.reason}`,
  );
  const unitFlag = at.kind === "checkpoint" ? ` --unit ${shellArg(at.unit)}` : "";
  const retry = at.kind === "checkpoint"
    ? blockingSensorOverrideVerify(at.unit, at.checkpointKind)
    : blockingSensorOverrideReport(slug, at.reportResult);
  const where = at.kind === "checkpoint" ? `"${slug}" for unit "${at.unit}"` : `"${slug}"`;
  // At the stage gate the engine settles itself after every Unit's checkpoint,
  // the refusal is the agent's step, as the checkpoint's is.
  const stage = at.kind === "gate" ? findStageBySlug(slug) : undefined;
  const late = stage !== undefined && lookAgainInCall(() => engineSettlesLateGate(pd, stateContent, stage));
  const refuse = late
    ? (message: string): never => {
      throw new BlockingCheckStepError(message);
    }
    : error;
  // The person chose the Override and the agent's own next step is named
  // (leave Continue automatically first, or the exact choice): it goes on in
  // the same turn.
  const refuseOwnStep = late ? (message: string): never => refuseForAgent(message, { personDecided: true }) : error;
  if (overrideRequested) {
    if (isAutonomousMode(stateContent)) {
      refuseOwnStep(
        `Refusing blocking sensor override for ${where}: Construction Autonomy Mode ` +
          "is autonomous. Unattended runs must halt on blocking sensor findings or " +
          "unavailable evaluations. When the person chooses the override, run " +
          `\`${aidlcToolInvocation("bolt")} set-autonomy --mode gated\` (Construction then stops for ` +
          `approval at each Bolt), then ${at.kind === "checkpoint" ? `run \`${retry}\` again` : "report with the override again"}.`,
      );
    }
    if (overrideInput?.trim() !== BLOCKING_SENSOR_OVERRIDE_CHOICE) {
      refuseOwnStep(
        `Refusing blocking sensor override for ${where}: --user-input must be the ` +
          `exact offered choice "${BLOCKING_SENSOR_OVERRIDE_CHOICE}".`,
      );
    }
    if (!hasBlockingSensorOverrideAuthorization(pd, slug, at.kind === "checkpoint" ? at.unit : null)) {
      refuse(
        `Refusing blocking sensor override for ${where}: no fresh authorization receipt ` +
          `proves that "${BLOCKING_SENSOR_OVERRIDE_CHOICE}" was offered and selected after ` +
          `a HUMAN_TURN. Record the decision and exact answer through ${aidlcToolInvocation("log")}, then retry.`,
      );
    }
    return;
  }
  refuse(
    `Blocking gate sensor evaluation did not pass for ${where}. Sensors: ` +
      `${sensorIds.join(", ")}. Detail paths: ${detailPaths.join(", ") || "none"}. ` +
      `Reasons: ${reasons.join("; ")}. Fix the findings and retry, or first run ` +
      `${aidlcToolInvocation("log")} decision --stage ${slug}${unitFlag} ` +
      `--decision "${BLOCKING_SENSOR_OVERRIDE_DECISION}" --options ` +
      `"${BLOCKING_SENSOR_OVERRIDE_OPTIONS.join(",")}", present those choices, and ` +
      `after the human selects "${BLOCKING_SENSOR_OVERRIDE_CHOICE}" record it with ` +
      `${aidlcToolInvocation("log")} answer${at.kind === "checkpoint" ? ` --stage ${slug}${unitFlag}` : ""}. Then retry: ` +
      `${retry}. Autonomous mode cannot override.` +
      // Asked per Unit, the person's "switch the check off for this work" is the work's switch, not one Unit's Override.
      (at.kind === "checkpoint"
        ? ` If the person asked to switch the checks off for this piece of work, that is no pick: run ` +
          `\`${aidlcToolInvocation("orchestrate")} next --sensors off\` instead and follow its step.` +
          (at.overrodeAt === undefined ? "" : ` ${at.overrodeAt}`)
        : ""),
  );
}

function addBlockingSensorOverrideFields(
  fields: Record<string, string>,
  issues: BlockingSensorIssue[],
  overrideRequested: boolean,
): void {
  if (issues.length === 0 || !overrideRequested) return;
  fields["Blocking Sensor Override"] = "true";
  fields["Blocking Sensor IDs"] = [
    ...new Set(issues.map((issue) => issue.sensorId)),
  ].join(",");
  const detailPaths = issues.flatMap((issue) =>
    issue.detailPath === null ? [] : [issue.detailPath]
  );
  if (detailPaths.length > 0) {
    fields["Blocking Sensor Detail Paths"] = detailPaths.join(",");
  }
  fields["Blocking Sensor Reasons"] = issues
    .map((issue) => `${issue.sensorId}: ${issue.reason}`)
    .join("; ");
}

function verifyGateOpeningGuards(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  personCall?: PersonApproval,
  keptReview?: KeptReview,
): void {
  verifyStageArtifacts(pd, stage, "present-approval-gate", personCall !== undefined);
  verifySummaryConfirmationPrecondition(pd, content, stage);
  verifyPipelineLinkPrecondition(pd, stage);
  if (!reviewerGateGuardDisabled()) {
    verifyReviewerPrecondition(pd, content, stage, "present-approval-gate", true, personCall, keptReview);
  }
  sayEditedReview(pd, content, stage);
}

// The gate tells the person, once and in one line, when the review it stands
// on records a review edited after the reviewer finished (Review Edited After
// Reviewer on the fresh terminal receipt), a verdict the reviewer's dispatch
// dictated (Review Verdict Dictated), or a verdict recorded before any reviewer
// finished (Reviewer Finished Before Verdict). Strict only: relaxed and off
// said it when the verdict was recorded. The verdict and the gate are
// unchanged: the person approves as today or has the reviewer run again.
// gate-start admits the gate twice (once before its lock, once under it), so a
// line already said in this command is not said again (saidAtGate).
function sayEditedReview(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  unit?: string,
): void {
  // A line, never a check: nothing here refuses, and a scan that cannot run
  // says nothing (the reviewer precondition before it is the gate's check).
  try {
    if (!stage.reviewer || reviewerGateGuardDisabled() || guardPolicyAcceptsChanges(pd, content)) return;
    const reviewClass = resolveReviewClass(stage.review_class ?? "adversarial", getField(content, "Scope") ?? "", content);
    if (reviewClass === "none") return;
    const receipts = freshReviewReceipts(pd, content, stage, { reviewClass });
    const edited = receipts.editedVerdicts ?? new Set<string>();
    const dictated = receipts.dictatedVerdicts ?? new Set<string>();
    const noReviewer = receipts.noReviewerVerdicts ?? new Set<string>();
    // The stage gate speaks for every review it stands on: the stage's own, or
    // one per Unit of a per-unit stage; a Unit gate speaks for its Unit only.
    const scopes = unit === undefined
      ? [...(receipts.stageVerdict !== null ? [""] : []), ...receipts.unitVerdicts.keys()]
      : receipts.unitVerdicts.has(unit) ? [unit] : [];
    const lines = [
      ...scopes.filter((scope) => edited.has(scope))
        .map((scope) => editedReviewNotice(stage.name, scope === "" ? undefined : scope)),
      ...scopes.filter((scope) => dictated.has(scope))
        .map((scope) => dictatedReviewNotice(stage.name, scope === "" ? undefined : scope)),
      ...scopes.filter((scope) => noReviewer.has(scope))
        .map((scope) => noReviewerNotice(stage.name, scope === "" ? undefined : scope)),
    ];
    const unsaid = lines.filter((line) => !saidAtGate.has(line));
    for (const line of unsaid) saidAtGate.add(line);
    if (unsaid.length > 0) printLine(JSON.stringify({ change_notices: unsaid }));
  } catch {
    // The line is for the person; a scan that cannot run leaves the gate as it was.
  }
}

// A `mode: subagent` stage whose lead agent the record shows was neither sent
// nor finished since its work began may have been done in the main chat (#4692).
// Its gate rows record that, with no line for the person; nothing refuses, as for a
// review no reviewer finished (#943), whose reading this shares: a row naming
// the lead (any case, alone or in a crew) since that work began is the lead
// taking part, and every doubt noReviewerFinishedSinceReview names (another
// host whose dispatch record does not show it, a worktree, a background agent
// sent since, a finish that names no agent) leaves the field off. A swarm's Units
// run in their own checkouts, so a swarm leaves it off too.
function leadAgentFields(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
): Record<string, string> {
  try {
    const lead = stage.lead_agent?.trim().toLowerCase() ?? "";
    if (stage.mode !== "subagent" || lead === "" || stage.phase === "initialization") return {};
    if ((isPerUnitStage(stage) && isConstructionSwarmEnabled(content)) || swarmWorkerWorktreeMeta(pd) !== null) return {};
    const selection = resolveWorkflowSelection(pd);
    if (selection.intent === null) return {};
    const events = readAuditShardEvents(pd, selection.intent, selection.space);
    // Where the stage's work began: the newest workflow start, jump that
    // reaches it, or (stage-major) start of it. A rejection is no boundary
    // here: a revision made in this chat after the lead did the work is not
    // the stage done without its lead. Of rows tied in one second, the first,
    // so a row in that second counts as since.
    const unitMajor = unitMajorStageFloors(content);
    const starts = sortAttemptEvents(events).filter((row) =>
      !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:") &&
      (row.event === "WORKFLOW_STARTED" ||
        (row.event === "STAGE_JUMPED" && stageJumpReaches(row.block, stage.slug)) ||
        (!unitMajor && row.event === "STAGE_STARTED" && auditBlockField(row.block, "Stage") === stage.slug)));
    const newest = starts.at(-1);
    const boundary = newest === undefined ? undefined : starts.find((row) => row.timestamp === newest.timestamp);
    if (boundary === undefined) return {};
    const namesLead = (row: AuditShardEvent): boolean =>
      (row.event === "SUBAGENT_DISPATCHED" || row.event === "SUBAGENT_COMPLETED") &&
      !attemptEventDefinitelyBefore(row, boundary) &&
      (auditBlockField(row.block, "Agent Type") ?? "").split(",").some((agent) => agent.trim().toLowerCase() === lead);
    if (events.some(namesLead)) return {};
    // No row of the lead since the boundary: whether that absence is evidence
    // is the reviewer's reading, with the lead in the reviewer's place.
    const request = { reviewer: stage.lead_agent, reviewFile: "", row: boundary };
    return noReviewerFinishedSinceReview(pd, events, request, selection) ? { [LEAD_AGENT_ON_RECORD_FIELD]: "no" } : {};
  } catch {
    return {};
  }
}

// True when any non-doc file exists in the workspace - a file outside the
// aidlc/ workspace tree and the harness dirs. Bounded shallow walk (one level
// into each top-level dir is enough to detect src/<file>); avoids a full
// recursive scan.
function workspaceHasSourceFile(pd: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(pd);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (HARNESS_DOC_DIRS.has(entry)) continue;
    const p = join(pd, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isFile()) return true; // a file at workspace root counts
    if (st.isDirectory()) {
      // Any file anywhere beneath a non-harness top-level dir (e.g. src/).
      try {
        if (dirHasFile(p)) return true;
      } catch {
        /* unreadable dir - skip */
      }
    }
  }
  return false;
}

// Recursive existence probe: does this directory contain any file? Short-
// circuits on the first file found.
function dirHasFile(dir: string): boolean {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isFile()) return true;
    if (st.isDirectory() && dirHasFile(p)) return true;
  }
  return false;
}

// A git-reported path (status --porcelain or diff --name-only output) counts as
// "source work" when its FIRST segment is not a harness/doc dir - i.e. it is a
// real workspace file (src/..., a root file), not an aidlc/ planning doc or
// framework file. Mirrors HARNESS_DOC_DIRS, the same set the FS walk skips.
function isNonDocPath(p: string): boolean {
  const rel = p.trim().replace(/^"|"$/g, ""); // git -z not used; strip any quoting
  if (rel.length === 0) return false;
  const firstSeg = rel.split("/")[0];
  return !HARNESS_DOC_DIRS.has(firstSeg);
}

// Git-aware "did this workspace get real source work?" signal (issue #366
// Update 3). Distinguishes "code produced this session" from a brownfield repo's
// pre-existing src/ - which the bare filesystem check cannot. True when EITHER:
//   1. the working tree has an uncommitted/untracked non-doc change
//      (`git status --porcelain`), OR
//   2. the last commit touched a non-doc path (`git diff --name-only HEAD~1 HEAD`)
//      - so commit-then-approve (clean tree) still passes, closing Update 3's
//      clean-working-tree false-block.
// Returns null (NOT false) on any git error or a HEAD~1 miss (a single-commit or
// 0-commit repo has no parent to diff), so the caller falls back to the
// filesystem check rather than wrongly refusing a greenfield first commit. A
// resolved HEAD~1 whose last commit is doc-only returns false (a real
// "no recent code", e.g. a brownfield clean tree), so the guard still refuses.
function gitHasSourceWork(pd: string, outside = false): boolean | null {
  const porcelain = git(pd, ["status", "--porcelain"], outside);
  if (porcelain === null) return null;
  // `XY <path>` per line; renames are `orig -> new` (take the new path).
  for (const line of porcelain.split("\n")) {
    if (line.trim().length === 0) continue;
    const pathPart = line.slice(3);
    const candidate = pathPart.includes(" -> ")
      ? pathPart.split(" -> ")[1]
      : pathPart;
    if (isNonDocPath(candidate)) return true;
  }
  // Clean (or doc-only) working tree - check whether the LAST commit added code,
  // covering the commit-then-approve pattern. HEAD~1 is absent on the very first
  // commit; that diff errors -> git() returns null.
  const lastCommit = git(pd, ["diff", "--name-only", "HEAD~1", "HEAD"], outside);
  if (lastCommit !== null) {
    for (const line of lastCommit.split("\n")) {
      if (isNonDocPath(line)) return true;
    }
    // HEAD~1 resolved and the last commit was doc-only: a definitive "no recent
    // code" (e.g. a brownfield repo whose src/ predates this session), so return
    // false to refuse - the FS fallback would wrongly pass on the pre-existing
    // src/.
    return false;
  }
  // HEAD~1 did NOT resolve (a single-commit repo has no parent): we could not
  // inspect the last commit at all, so this is the documented "0-commit / HEAD~1
  // miss" case - return null (NOT false) so the caller falls back to the
  // filesystem probe rather than false-refusing a greenfield first-commit whose
  // sole commit holds the source.
  return null;
}

// The source-work signal for one directory: git-aware when it is a git repo
// (precise - tells session-produced code from a brownfield baseline), else the
// filesystem-existence fallback (shell-free, reliable in non-git workspaces and
// the test fixtures). Fail-open: a git error falls back to the FS check.
function dirHasSourceWork(dir: string, outside = false): boolean {
  if (isGitRepo(dir, outside)) {
    const gitVerdict = gitHasSourceWork(dir, outside);
    if (gitVerdict !== null) return gitVerdict;
  }
  return workspaceHasSourceFile(dir);
}

// What the source-work check found: whether any place the work's code may be
// in shows source work, where AI-DLC looked (the project folder's name, then
// each other checkout, project-relative inside the project and its own path
// outside it), and the place that said yes when it was not the project root.
interface SourceWorkLook {
  found: boolean;
  lookedIn: string[];
  foundIn: string | null;
}

// The workspace_requires signal. The code may live outside the project root's
// own git: in one of the intent's recorded repos (the set the review source
// binding and the unit manifest follow), in a checkout the work recorded
// (`intent add-checkout`, or a Unit's claim inside it), in a child repo, clone
// or worktree made after the intent recorded its repos, in a linked worktree of
// any of those, or in a checkout the root's git ignores (a worktree of a repo
// kept outside the project, placed inside it). Each is asked the root's own
// question, and a source change since this stage attempt began counts too:
// committing the code and then the records leaves the last commit docs only.
//
// A checkout found when the check runs is asked only where the review can see
// it change (sourceWalkReach). Code kept where it cannot (a harness folder such
// as Claude Code's .claude/worktrees/, outside the project or on another drive)
// and not recorded is not counted, so it goes the person's way with the note,
// and no record says AI-DLC found code its review does not cover. A recorded
// checkout is walked by the review, so it is asked; one no longer on disk is
// left out of where AI-DLC looked.
//
// A recorded name is text in the committed intents.json, and a folder shaped
// like a repo (HEAD, objects/, refs/, config) can be committed by anyone whose
// repo the person clones; a .git entry cannot. Git run in such a folder reads
// the author's committed config and runs its commands, so git is asked only in
// a folder with a real .git entry (a clone, submodule, init or worktree the
// person made; a worktree's .git file names a gitdir in a repo on this machine,
// whose config is theirs); any other recorded folder gets the filesystem check
// alone. AI-DLC's own Bolt worktrees under .aidlc/ are left out: the swarm's
// convergence is their authority.
function workspaceHasWork(pd: string, content: string | null, slug: string): SourceWorkLook {
  const root = realPathOr(pd);
  const asked = new Set<string>();
  const lookedIn: string[] = [];
  const gitCheckouts: string[] = [];
  let source: WorkspaceSourceState | null | undefined;
  const currentSource = (): WorkspaceSourceState | null => {
    if (source === undefined) {
      try {
        source = workspaceSourceState(pd);
      } catch {
        source = null;
      }
    }
    return source;
  };
  const checkouts = readRecordedSourceCheckouts(pd);
  let reaches: ((dir: string) => boolean) | null = null;
  const reviewReaches = (dir: string): boolean => {
    reaches ??= sourceWalkReach(pd, currentSource()?.listing ?? null, checkouts);
    return reaches(dir);
  };
  const ask = (dir: string, viaGit: boolean): boolean => {
    const real = realPathOr(dir);
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (asked.has(key)) return false;
    asked.add(key);
    lookedIn.push(checkoutLabel(root, real));
    if (!viaGit) return workspaceHasSourceFile(real);
    gitCheckouts.push(real);
    return dirHasSourceWork(real, !withinDir(root, real));
  };
  const at = (dir: string): SourceWorkLook => ({
    found: true,
    lookedIn,
    foundIn: checkoutLabel(root, realPathOr(dir)),
  });

  if (ask(pd, true)) return { found: true, lookedIn, foundIn: null };
  for (const repo of intentRepos(pd)) {
    if (!isValidRepoName(repo)) continue;
    const dir = repoDir(pd, repo);
    if (ask(dir, isGitRepoDir(dir))) return at(dir);
  }
  for (const checkout of checkouts) {
    try {
      if (!statSync(checkout.real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (ask(checkout.real, hasRealGitEntry(checkout.real))) return at(checkout.real);
  }
  for (const repo of discoverSiblingRepos(pd)) {
    if (!isValidRepoName(repo)) continue;
    const dir = repoDir(pd, repo);
    if (reviewReaches(dir) && ask(dir, true)) return at(dir);
  }
  const own = join(root, ".aidlc");
  for (const checkout of [...gitCheckouts]) {
    for (const worktree of linkedWorktrees(checkout, !withinDir(root, checkout))) {
      if (withinDir(own, realPathOr(worktree)) || !isGitRepoDir(worktree)) continue;
      if (reviewReaches(worktree) && ask(worktree, true)) return at(worktree);
    }
  }
  for (const checkout of nestedCheckouts(root)) {
    if (reviewReaches(checkout) && ask(checkout, true)) return at(checkout);
  }
  if (content !== null && sourceChangedSinceStageStarted(pd, content, slug, currentSource())) {
    return { found: true, lookedIn, foundIn: "a source change since the stage started" };
  }
  return { found: false, lookedIn, foundIn: null };
}

function realPathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

function withinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function checkoutLabel(root: string, dir: string): string {
  if (!withinDir(root, dir)) return dir;
  const rel = relative(root, dir);
  return rel === "" ? basename(root) : rel.split(sep).join("/");
}

// The worktrees git lists for the checkout at `dir`: its repository's main
// checkout and every linked worktree, wherever they are, leaving out bare and
// prunable entries.
function linkedWorktrees(dir: string, outside: boolean): string[] {
  const out = git(dir, ["worktree", "list", "--porcelain"], outside);
  if (out === null) return [];
  const listed: string[] = [];
  for (const record of out.replace(/\r\n/g, "\n").split(/\n\n+/)) {
    const lines = record.split("\n");
    const head = lines.find((line) => line.startsWith("worktree "));
    if (
      head === undefined ||
      lines.includes("bare") ||
      lines.some((line) => line === "prunable" || line.startsWith("prunable "))
    ) {
      continue;
    }
    listed.push(resolvePath(dir, head.slice("worktree ".length)));
  }
  return listed;
}

// Checkouts inside the project that its root's git does not track: within each
// folder git lists as untracked or ignored (each top-level folder when the root
// is not a git work tree), up to NESTED_CHECKOUT_DEPTH levels down, the first
// folder on each path that holds a .git entry. lstat only, so the walk never
// follows a link or a junction; it leaves out AI-DLC's own aidlc/ and .aidlc/
// and the dependency and cache folders the source fingerprint leaves out, and
// reads at most NESTED_CHECKOUT_ENTRY_BUDGET entries in all.
function nestedCheckouts(root: string): string[] {
  const starts: string[] = [];
  const listed = git(root, ["status", "--porcelain", "-z", "--ignored", "--untracked-files=normal", "--", "."]);
  const at = listed === null ? null : projectInRepo(root);
  if (listed !== null && at !== null) {
    // Porcelain paths are relative to the repository's top, which is above the
    // project when it is a folder of a larger repo.
    for (const entry of listed.split("\0")) {
      if (!entry.startsWith("?? ") && !entry.startsWith("!! ")) continue;
      const path = inProject(at.prefix, entry.slice(3));
      if (path?.endsWith("/")) starts.push(path.slice(0, -1));
    }
  } else {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) starts.push(entry.name);
      }
    } catch {
      return [];
    }
  }
  const found: string[] = [];
  let budget = NESTED_CHECKOUT_ENTRY_BUDGET;
  const visit = (dir: string, depth: number): void => {
    if (hasRealGitEntry(dir)) {
      found.push(dir);
      return;
    }
    if (depth >= NESTED_CHECKOUT_DEPTH || budget <= 0) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      budget -= 1;
      if (budget < 0) return;
      if (entry.isDirectory() && !SOURCE_FINGERPRINT_HARD_EXCLUDED_DIRS.has(entry.name)) {
        visit(join(dir, entry.name), depth + 1);
      }
    }
  };
  for (const start of starts) {
    const parts = start.split("/");
    if (
      parts[0] === "aidlc" ||
      parts[0] === ".aidlc" ||
      parts.some((part) => SOURCE_FINGERPRINT_HARD_EXCLUDED_DIRS.has(part))
    ) {
      continue;
    }
    const dir = join(root, ...parts);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    visit(dir, 0);
  }
  return found;
}

// Whether any source outside AI-DLC's own files changed since this stage
// attempt began: the attempt's Source Baseline against the source as it is now.
// Code committed and then followed by a records-only commit shows here; a
// brownfield tree with nothing new since the stage began does not. Anything
// unreadable proves nothing.
function sourceChangedSinceStageStarted(
  pd: string,
  content: string,
  slug: string,
  current: WorkspaceSourceState | null,
): boolean {
  try {
    const baseline = currentStageSourceBaseline(pd, slug, unitMajorStageFloors(content));
    if (baseline.state !== "ready") return false;
    if (current === null) return false;
    return sourceChangedOutsideAidlc(
      pd,
      recordedSourceListingUnderCurrentBoundary(baseline.listing, current.listing),
      current.listing,
    ).length > 0;
  } catch {
    return false;
  }
}

// Whether this workflow floors a stage's attempts per Unit, as its receipts do.
function unitMajorStageFloors(content: string): boolean {
  return getField(content, "Construction Iteration")?.trim() === "unit-major" ||
    getField(content, "Construction Checkpoints") === "enabled";
}

// Where AI-DLC looked, said the way a person reads a list: the first three by
// name, then how many more.
function lookedInWords(lookedIn: string[]): string {
  if (lookedIn.length > 3) return `${lookedIn.slice(0, 3).join(", ")} and ${lookedIn.length - 3} more`;
  if (lookedIn.length <= 1) return lookedIn.join("");
  return `${lookedIn.slice(0, -1).join(", ")} and ${lookedIn.at(-1)}`;
}

// The source-work rows of this stage attempt, or null when the audit cannot be
// read (callers then go the person's way).
function sourceWorkOutcomes(pd: string, content: string, slug: string): { floor: string; outcomes: string[] } | null {
  try {
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(pd, undefined, undefined, unreadable);
    if (unreadable.length > 0) return null;
    const floor = latestMainWorkflowStageRunFloorForProject(pd, slug, unitMajorStageFloors(content), undefined, rows);
    const outcomes = rows
      .filter((row) =>
        row.event === "SOURCE_WORK_NOT_FOUND" &&
        auditBlockField(row.block, "Stage") === slug &&
        auditBlockField(row.block, "Run floor") === floor
      )
      .map((row) => auditBlockField(row.block, "Outcome") ?? "");
    return { floor, outcomes };
  } catch {
    return null;
  }
}

// Record one outcome for this stage attempt, once. "failed" when the row
// could not be written.
function recordSourceWork(
  pd: string,
  content: string,
  slug: string,
  outcome: string,
  look: SourceWorkLook,
  details: string,
): "written" | "already" | "failed" {
  const seen = sourceWorkOutcomes(pd, content, slug);
  if (seen === null) return "failed";
  if (seen.outcomes.includes(outcome)) return "already";
  try {
    emitAudit(pd, "SOURCE_WORK_NOT_FOUND", {
      Stage: slug,
      "Run floor": seen.floor,
      Outcome: outcome,
      "Looked In": look.lookedIn.join(", "),
      Details: details,
    });
    return "written";
  } catch {
    return "failed";
  }
}

// The line the person hears, recorded and said once in this stage attempt (and
// said anyway when the record cannot take it). The engine's own preflight only
// asks, so it neither records nor says anything.
function sayAndRecordSourceWork(
  pd: string,
  content: string,
  slug: string,
  outcome: string,
  look: SourceWorkLook,
  line: string,
): void {
  if (changeControlPreflight) return;
  if (recordSourceWork(pd, content, slug, outcome, look, line) !== "already") {
    printLine(JSON.stringify({ change_notices: [line] }));
  }
}

// The check found no new code where it looked. Guard Policy off lets the work
// carry on (a team's memory-held strict resolves to strict here and keeps the
// check). Otherwise the agent's own first report in this stage attempt is
// refused, naming the way on that always works: report again, and the approval
// question goes to the person with the note. A later report, the person's own
// approval, or a first refusal that cannot be recorded or read back opens the
// gate with the note instead, and the approval records it. Under strict or
// relaxed, where an approval would not be a person's reply after the gate (an
// autonomous Construction gate, the human-presence check switched off, an
// unattended run), and for the agent's own completion verbs, the refusal stays.
function sourceWorkNotFound(
  pd: string,
  content: string,
  stage: { slug: string; name: string; phase: string; for_each?: string; workspace_requires?: boolean },
  action: ReviewerPreconditionAction,
  look: SourceWorkLook,
  personsWord: boolean,
): void {
  const where = lookedInWords(look.lookedIn);
  const found = `AI-DLC found no source changes under ${where}.`;
  const atGate = `${found} If your code is somewhere else, approve as usual; if it is missing, ask for changes.`;
  let policy: string;
  try {
    policy = resolveGuardPolicy(pd, content).value;
  } catch {
    policy = "strict";
  }
  if (policy === "off") {
    sayAndRecordSourceWork(pd, content, stage.slug, SOURCE_WORK_STOOD_ASIDE, look, action === "present-approval-gate" ? atGate : found);
    return;
  }
  const personReplies =
    !isAutonomousConstructionGate(content, stage, pd) &&
    !humanPresenceGuardDisabled(pd) &&
    humanTurnMintAllowed();
  if (personReplies && action === "complete" && personsWord) return;
  if (personReplies && action === "present-approval-gate") {
    const seen = sourceWorkOutcomes(pd, content, stage.slug);
    const told = seen === null ||
      seen.outcomes.includes(SOURCE_WORK_TOLD_AGENT) ||
      seen.outcomes.includes(SOURCE_WORK_TO_PERSON);
    if (personsWord || told) {
      sayAndRecordSourceWork(pd, content, stage.slug, SOURCE_WORK_TO_PERSON, look, atGate);
      return;
    }
    // The first report. Whoever refuses it (the engine's preflight or this
    // tool) records the refusal, so the next report can tell it was said; the
    // engine's read-only probes record nothing.
    const toldAgent = `${found} The agent was asked to write the code, or to report again for the approval question.`;
    if (
      !isReadOnlyEngineProbe() &&
      recordSourceWork(pd, content, stage.slug, SOURCE_WORK_TOLD_AGENT, look, toldAgent) === "failed"
    ) {
      sayAndRecordSourceWork(pd, content, stage.slug, SOURCE_WORK_TO_PERSON, look, atGate);
      return;
    }
  }
  const lift = personReplies && action === "present-approval-gate";
  const recordCheckoutStep =
    `record it with \`${aidlcDispatcherInvocation("intent add-checkout <its path>")}\`, have the review ` +
    "recorded again and report again";
  const message =
    `${reviewerPreconditionPrefix(stage.slug, action)}: it is a code-producing stage ` +
      `(workspace_requires) but no source work is evident under ${where}, outside the aidlc/ ` +
      `workspace tree. In a git workspace this means no uncommitted change, no code in the last ` +
      `commit and no source change since the stage started; otherwise no source file exists. ` +
      `Planning docs alone do not satisfy ${stage.name} - ` +
      (lift
        ? `write the code if it is not written yet (a source change not committed yet counts, as does ` +
          `code in the last commit). If it is in a checkout AI-DLC does not walk (a worktree in a harness ` +
          `folder or outside the project), ${recordCheckoutStep}. If the code is somewhere else AI-DLC ` +
          `does not look, run the same report again: the approval question then goes to the person with this note.`
        : `write the code to the workspace (a source change not committed yet counts, as does code in ` +
          `the last commit), then run the same report again; if it is in a checkout AI-DLC does not walk ` +
          `(a worktree in a harness folder or outside the project), ${recordCheckoutStep}.`);
  refuseStateGuard(pd, content, stage, {
    code: "REQUIRED_SOURCE_WORK_MISSING",
    blockedAction: action,
    invariant: "A workspace-producing stage contains application source work.",
    userMessage: message,
  });
}

// The record of what the source-work check found, for the gate and approval rows.
function sourceWorkFields(): Record<string, string> {
  return sourceWorkNote === null ? {} : { "Source Work": sourceWorkNote };
}

// The guard itself. Called from approve/advance/finalize/complete-workflow
// BEFORE any state mutation, so a refusal (error() -> process.exit) leaves state
// untouched. `stage` is the StageEntry being completed. No-op when bypass active.
// `personsWord`: the action carries the person's own approval.
function verifyStageArtifacts(
  pd: string,
  stage: { slug: string; name: string; phase: string; for_each?: string; mode?: string; produces?: string[]; produces_kinds?: Record<string, string[]>; workspace_requires?: boolean },
  action: ReviewerPreconditionAction = "complete",
  personsWord = false,
): void {
  sourceWorkNote = null;
  if (artifactGuardDisabled(pd)) return;

  // A settled autonomous swarm proved its work through the referee's per-unit
  // convergence and source-merge ledger. Reviewed records now land in main, but
  // file presence alone cannot replace that complete-set authority.
  let settledSwarm = false;
  let stateContent: string | null = null;
  try {
    stateContent = readStateFile(pd);
  } catch {
    // No readable state file: not a swarm settle; stay strict.
  }
  if (stateContent !== null) {
    settledSwarm = settledSwarmForArtifactGuardOrError(
      pd,
      stage,
      stateContent,
      action,
    );
  }
  if (settledSwarm) return;

  if (!producesArtifactsExist(pd, stage)) {
    const message = KNOWN_CODEKB_STAGES.has(stage.slug)
      ? `${reviewerPreconditionPrefix(stage.slug, action)}: required artifacts are missing ` +
        `(${missingCodekbList(pd, stage)}). Write them, then run the same report again.`
      : `${reviewerPreconditionPrefix(stage.slug, action)}: none of its declared artifacts exist ` +
        `under the intent's record directory. The stage protocol requires ${stage.name} ` +
        `to produce output before the gate. Produce the artifacts ` +
        `(declared: ${(stage.produces ?? []).join(", ") || "none"}), then run the same report again.`;
    refuseStateGuard(pd, stateContent ?? readStateFile(pd), stage, {
      code: "REQUIRED_ARTIFACTS_MISSING",
      blockedAction: action,
      invariant: "Every applicable required output exists before certification.",
      userMessage: message,
    });
  }

  if (stage.workspace_requires) {
    const content = stateContent ?? readStateFile(pd);
    const look = workspaceHasWork(pd, content, stage.slug);
    sourceWorkNote = look.found
      ? look.foundIn === null ? null : `found in ${look.foundIn}`
      : `not found under ${look.lookedIn.join(", ")}`;
    if (!look.found) sourceWorkNotFound(pd, content, stage, action, look, personsWord);
  }
}

// Change Control at a governed checkpoint of this tool. The shared read-only
// checks (the summary evidence, the receipt scan) read the setting only when
// they meet an input change after an approval, and say so; they fall back to
// strict on a resolution failure. When one has read it, this tool resolves it
// again as the mutating caller: an invalid memory `Mode:` value is then the
// validation error naming the file and the allowed values, and a transition
// records a memory edit that moved the value. Then it writes the CHANGE_ACCEPTED
// rows for the changes the check accepted under `relaxed` and prints the
// one-line sentences as their own JSON line so the engine's report carries them
// onto its directive and a direct caller sees them the same way. The engine's
// in-process preflight runs the same admission checks as a question, not a
// transition, so it resolves without writing and observes nothing.
function observeChangeControl(
  pd: string,
  content: string,
  checked: { changeControlRead?: boolean; acceptedChanges?: AcceptedChange[] },
): void {
  const selection = resolveWorkflowSelection(pd);
  const changeControlSelection = {
    intent: selection.intent ?? undefined,
    space: selection.space,
  };
  if (!checked.changeControlRead) return;
  if (changeControlPreflight) {
    resolveChangeControl(pd, content, { selection: changeControlSelection });
    return;
  }
  governedChangeControl(pd, content, changeControlSelection);
  const notices = recordAcceptedChanges(
    pd,
    checked.acceptedChanges ?? [],
    changeControlSelection,
  );
  if (notices.length > 0) printLine(JSON.stringify({ change_notices: notices }));
}

// A change outside every unit's work that is kept (relaxed or off, or a start
// record lost on this machine): recorded once and said once, the same way the
// receipt scan's accepted changes are.
function acceptOutsideUnitChanges(pd: string, content: string, change: AcceptedChange): void {
  observeChangeControl(pd, content, { changeControlRead: true, acceptedChanges: [change] });
}

function verifySummaryConfirmationPrecondition(
  pd: string,
  content: string,
  stage: {
    slug: string;
    name: string;
    phase: string;
    outputs?: string;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
    for_each?: string;
    summary_confirmation?: "required" | "if-present";
  },
): void {
  const evidence = checkSummaryConfirmationEvidence(pd, stage, {
    stateContent: content,
  });
  observeChangeControl(pd, content, evidence);
  if (evidence.ok) return;
  refuseStateGuard(pd, content, stage, {
    code: evidence.refusal?.code ?? "SUMMARY_EVIDENCE_INVALID",
    blockedAction: "summary-confirmation",
    invariant:
      evidence.refusal?.invariant ??
      "Generated outputs descend from a current human-backed summary confirmation.",
    userMessage: evidence.message,
    summaryCoverage: evidence.summaryCoverage,
  });
}

// --- Reviewer precondition (§12a / RFC Track 1) -----------------------------
//
// A stage that declares a `reviewer` cannot open its approval gate or complete
// until the reviewer step actually ran — proven by a terminal REVIEW_COMPLETED
// row (written by the tool actor `aidlc-log.ts review --verdict`). Hard on the
// review HAVING HAPPENED, soft on the verdict (a NOT-READY-after-cap still lets
// the human approve).
//
// This lives beside the artifact guard in both gate-opening handlers and all
// four completing handlers, not in orchestrate's report: direct recovery calls
// must not bypass it (issues #366 and #551).
//
// The audit read is FLOORED (mirrors swarmConvergedUnits / hasStageAuditEvent):
// only REVIEW_COMPLETED rows recorded AFTER the stage's latest STAGE_STARTED,
// any later GATE_REJECTED, and the latest relevant produces[] write count.
// Per-unit artifact writes invalidate only that unit's receipt. Without these
// floors a stale review from a prior stage-run, before a reject/revise, or
// before an artifact edit would clear the gate for work nobody re-reviewed.
//
// The row must match BOTH Stage AND Reviewer (a row naming the wrong reviewer —
// a typo, or the conductor self-certifying — must not satisfy it). On per-unit
// stages (for_each: unit-of-work) one review per stage is not enough: the
// Review accounting is per Unit, so EVERY unit must carry its own terminal review.
//
type ReviewerPreconditionAction = "complete" | "present-approval-gate";

// The way out for a spent recovery names the one Unit it is for, never the
// Unit the walk happens to be on.
function spentUnit(units: string[]): { unit?: string } {
  return units.length === 1 ? { unit: units[0] } : {};
}

// What a codekb stage's refusal names: per repository its missing files ("all
// 9 files" when none is there), the first five repositories, then a count.
function missingCodekbList(pd: string, stage: { produces?: string[] }): string {
  const NAMED = 5;
  const declared = (stage.produces ?? []).length;
  const missing = missingCodekbArtifacts(pd, stage);
  const named = missing.slice(0, NAMED).map(({ repo, files }) =>
    `${repo}: ${files.length === declared && declared > 1 ? `all ${declared} files` : files.join(", ")}`
  );
  const more = missing.length - named.length;
  return `${named.join("; ")}${more > 0 ? `; and ${more} more ${more === 1 ? "repository" : "repositories"}` : ""}`;
}

function reviewerPreconditionPrefix(
  slug: string,
  action: ReviewerPreconditionAction,
): string {
  return action === "present-approval-gate"
    ? `Cannot present "${slug}" for approval`
    : `Cannot complete "${slug}"`;
}

function refuseStateGuard(
  pd: string,
  content: string,
  stage: {
    slug: string;
    phase?: string;
    for_each?: string;
    reviewer?: string;
    review_artifact?: string;
    reviewer_max_iterations?: number;
    review_class?: "adversarial" | "advisory";
    workspace_requires?: boolean;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
  },
  input: {
    code: string;
    blockedAction: string;
    invariant: string;
    userMessage: string;
    unit?: string;
    // The Unit whose review a stage's refusal is about: its own review
    // accounting names the request, while the refusal stays the stage's.
    reviewUnit?: string;
    receipts?: ReturnType<typeof freshReviewReceipts>;
    summaryCoverage?: "current" | "stale" | "missing";
    autonomousBolt?: {
      unit: string;
      slug: string | null;
      batch: string | null;
    };
  },
): never {
  const attemptUnit = input.unit ?? input.reviewUnit;
  const snapshot = guardAttemptState(pd, content, stage, {
    ...(attemptUnit ? { unit: attemptUnit } : {}),
    ...(input.receipts ? { receipts: input.receipts } : {}),
    ...(input.summaryCoverage ? { summaryCoverage: input.summaryCoverage } : {}),
  });
  const teamGate = teamUnitGateStatus(pd, content, stage.slug, input.unit);
  const refusal = evaluateGuardRefusal({
    code: input.code,
    blockedAction: input.blockedAction,
    stage: stage.slug,
    ...(input.unit ? { unit: input.unit } : {}),
    projectDir: pd,
    stateContent: content,
    invariant: input.invariant,
    userMessage: input.userMessage,
    attempt: snapshot.attempt,
    humanAuthority: humanAuthorityState(pd),
    ...(teamGate ? { teamGate } : {}),
    ...(input.autonomousBolt ? { autonomousBolt: input.autonomousBolt } : {}),
  });
  throw new StateGuardRefusalError(refusal, snapshot.attempt, snapshot.resources);
}

// The person's own approval, carried through the admission chain. It goes over
// a review the agent asked for that has no verdict yet, or one whose verdict is
// the NOT-READY fallback no reviewer gave; the chain adds each such stage to
// unfinishedReviews, once, so the approval is recorded that way and its one
// line names them.
export interface PersonApproval {
  unfinishedReviews: string[];
}

function approvesOverUnfinishedReview(personCall: PersonApproval, slug: string): void {
  if (!personCall.unfinishedReviews.includes(slug)) personCall.unfinishedReviews.push(slug);
}

// A review request with no verdict yet that the person may approve over,
// including the recovery review they asked for again. A result that could not
// be verified still finishes first.
function approvableUnfinishedReview(
  pd: string,
  content: string,
  receipts: ReturnType<typeof freshReviewReceipts>,
  slug: string,
  personCall: PersonApproval | undefined,
  unit?: string,
): boolean {
  if (personCall === undefined) return false;
  const pending = unit === undefined ? receipts.stagePending : receipts.unitPending.get(unit);
  if (
    receipts.awaitingVerdict?.has(unit ?? "") !== true ||
    pending === null ||
    pending === undefined ||
    pending.verificationFailed === true ||
    !personMayApproveOverUnfinishedReview(pd, content)
  ) {
    return false;
  }
  approvesOverUnfinishedReview(personCall, slug);
  return true;
}

// A verdict that is the NOT-READY fallback no reviewer gave stands as before,
// and the person's approval over it is recorded and said as over a review that
// did not finish.
function noteVerdictNotFinished(
  receipts: ReturnType<typeof freshReviewReceipts>,
  slug: string,
  personCall: PersonApproval | undefined,
  unit?: string,
): void {
  if (personCall === undefined) return;
  const scopes = unit === undefined ? [...(receipts.unfinishedVerdicts ?? [])] : [unit];
  if (scopes.some((scope) => receipts.unfinishedVerdicts?.has(scope) === true &&
    (scope === "" ? receipts.stageVerdict !== null : receipts.unitVerdicts.has(scope)))) {
    approvesOverUnfinishedReview(personCall, slug);
  }
}

// Of the source paths changed since `start`, sorted, the ones a Unit's manifest
// could claim (`paths`): the stage's completion and `lookup source-changes`
// leave out the same ones. `claimed` takes out the paths the caller's Unit claims already
// cover. `ignored` holds the ones left out as ignored by git, which the lookup
// reads for the checkouts it cannot see into.
function unitClaimableSourceChanges(
  pd: string,
  stageSlug: string,
  start: ReadonlyMap<string, string>,
  changed: Iterable<string>,
  current: ReadonlyMap<string, string>,
  claimed: (pathKey: string) => boolean = () => false,
): { paths: string[]; ignored: Set<string> } {
  // AI-DLC's own files (its .gitignore block, AGENTS.md, a second tool's
  // install, the source registry) are no Unit's to claim, and neither is a
  // path Git ignores that a source manifest refuses to claim (build output, a
  // test run's record), nor one the registry's exclude list now leaves out of
  // the walk (a cache excluded after the stage started: its baseline entries
  // are nobody's change).
  const aidlcOwned = aidlcOwnedSourceKey(pd);
  // A file the agent changed before the person picked this work's plan, put
  // back since (the undo the pick's line named), holds what it held before
  // the agent's write: nobody's change.
  const putBack = putBackBeforePick(pd);
  let outsideClaims = [...changed].filter((pathKey) =>
    !aidlcOwned(pathKey) && !claimed(pathKey) && !putBack(pathKey, current.get(pathKey))
  );
  // Nor is a file another open piece of work in this folder claims: a second
  // chat building its own work here made it, so it is that work's change.
  if (outsideClaims.length > 0) {
    const otherWork = otherOpenWorkClaims(pd, stageSlug);
    outsideClaims = outsideClaims.filter((pathKey) => !otherWork.some((work) => sourceClaimCovers(pathKey, work.claims)));
  }
  // Nor is a file an early start's branch brought: it is where this Unit's branch started.
  if (outsideClaims.length > 0) {
    const brought = earlyStartBrought(pd, outsideClaims);
    if (brought.size > 0) outsideClaims = outsideClaims.filter((pathKey) => !brought.has(pathKey));
  }
  // Nor is a file the remote branch of its own repository holds as it is now: a teammate's commit pulled.
  if (outsideClaims.length > 0) {
    const remote = remoteBranchCopies(pd, start, current, outsideClaims);
    outsideClaims = outsideClaims.filter((pathKey) => remote.get(pathKey)?.held !== true);
  }
  const ignored = unclaimableIgnoredSourceKeys(pd, outsideClaims);
  const unclaimable = new Set(ignored);
  for (const key of registryExcludedSourceKeys(pd, outsideClaims)) unclaimable.add(key);
  const paths = outsideClaims
    .filter((pathKey) => !unclaimable.has(pathKey))
    .sort();
  return { paths, ignored };
}

// `lookup source-changes [<unit>]`: the source paths that changed since a
// Unit's Code Generation began, for the agent to check its account of the
// build against when it writes the Unit's `source-manifest.json`, so it need
// not run git for that (Kiro asks the person about a git command they have not
// allowed). Read-only. It sees AI-DLC's source walk, not who wrote a change:
// `listed_by` names the other Units whose manifest lists a path, and
// `not_listed` the places it leaves out because it cannot list them as a
// manifest claims them: a checkout recorded with `intent add-checkout` (one
// recorded after the build began reads as all created, save the files its own
// remote branch holds as they are), a folder a link leads
// to outside the project, and a checkout of its own the project's git ignores.
function sourceChangesSinceBuildStart(pd: string, unit: string | null): Record<string, unknown> {
  const named = unit === null ? {} : { unit };
  const unavailable = {
    ...named,
    available: false,
    note: "AI-DLC cannot compare the files here with where this build began: take the paths from the build's own account.",
  };
  try {
    const start = buildStartListing(pd, unit);
    const current = workspaceSourceState(pd);
    if (start === null || current === null) return unavailable;
    const recorded = recordedSourceListingUnderCurrentBoundary(start.listing, current.listing);
    const { paths, ignored } = unitClaimableSourceChanges(
      pd,
      "code-generation",
      recorded,
      sourceListingChangedKeys(recorded, current.listing),
      current.listing,
    );
    const listings = [recorded, current.listing];
    const keysOf = (mode: string): string[] => listings.flatMap((listing) =>
      [...listing].filter(([, entry]) => entry.startsWith(`${mode} `)).map(([key]) => key));
    // isLinkTargetListingKey decides whether a key is a link's target; the
    // link it goes through is the one its name starts with.
    const links = keysOf("120000");
    const linkOf = (key: string): string | null =>
      !listings.some((listing) => isLinkTargetListingKey(listing, key)) ? null
        : links.find((link) => key === `${link}@target` || key.startsWith(`${link}@target/`)) ?? null;
    // Listing keys of the links and the git-ignored checkouts the list leaves out.
    const leftOut = new Set<string>();
    const keys = paths.filter((key) => {
      const link = linkOf(key);
      if (link === null) return true;
      leftOut.add(link);
      return false;
    });
    const nestedCheckouts = ignored.size === 0 ? [] : keysOf("160000");
    for (const key of ignored) {
      const place = linkOf(key) ?? nestedCheckouts.find((checkout) => key === checkout || key.startsWith(`${checkout}/`));
      if (place !== undefined) leftOut.add(place);
    }
    const notListed = [...new Set([
      ...readRecordedSourceCheckouts(pd).map((entry) => entry.path.replace(/[\\/]+$/, "")),
      ...renderSourcePathKeys(leftOut),
    ])].sort();
    const others = unitSourceManifests(pd).filter((entry) => entry.unit !== unit);
    const changed = keys.flatMap((key) => {
      const parsed = splitSourcePathKey(key);
      if (parsed === null) return [];
      const listedBy = others.filter(({ manifest }) => sourceClaimCovers(key, manifest)).map((entry) => entry.unit);
      return [{
        ...(parsed.repo === "" ? {} : { repo: parsed.repo }),
        path: parsed.path,
        change: !current.listing.has(key) ? "deleted" : recorded.has(key) ? "modified" : "created",
        ...(listedBy.length === 0 ? {} : { listed_by: listedBy }),
      }];
    });
    return { ...named, since: start.since, changed, ...(notListed.length === 0 ? {} : { not_listed: notListed }) };
  } catch {
    return unavailable;
  }
}

function verifyReviewerPrecondition(
  pd: string,
  content: string,
  stage: {
    slug: string;
    name: string;
    phase: string;
    for_each?: string;
    mode?: string;
    reviewer?: string;
    reviewer_max_iterations?: number;
    review_class?: "adversarial" | "advisory";
    workspace_requires?: boolean;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
  },
  action: ReviewerPreconditionAction = "complete",
  requireReceiptExistence = true,
  personCall?: PersonApproval,
  keptReview?: KeptReview,
): void {
  if (!stage.reviewer) return; // stage declares no reviewer — nothing to enforce

  // Interactive directives omit the reviewer when the effective class resolves
  // to `none`; their completion path must use that same resolution or it asks
  // for a receipt the conductor was explicitly told not to create. Autonomous
  // swarm stages are the exception: their declared reviewer is the only
  // pre-merge verification inside each Bolt, so caps/overrides do not silence
  // the receipt requirement there.
  const autonomousSwarm = isAutonomousSwarmStage(pd, content, stage);
  const reviewClass = autonomousSwarm
    ? stage.review_class ?? "adversarial"
    : resolveReviewClass(
        stage.review_class ?? "adversarial",
        getField(content, "Scope") ?? "",
        content,
      );
  if (reviewClass === "none") {
    return;
  }

  const reviewer = stage.reviewer;

  // The fresh-receipt scan lives in aidlc-lib.ts (freshReviewReceipts) so the
  // review-freeze PreToolUse hook and this precondition read the SAME window:
  // event interleave (timestamp, buffer-position tiebreak), the stage-agnostic
  // WORKFLOW_STARTED/STAGE_JUMPED floor, the unit-major STAGE_STARTED skip,
  // and per-unit write invalidation are all documented there.
  // This precondition is a governed Change Control checkpoint when the scan met
  // reviewed content that changed after a terminal receipt: the setting is then
  // resolved here (an invalid memory value errors; a memory edit that moved it
  // is recorded), the rows for what the scan accepted under relaxed are written,
  // and the human is told once.
  // A Request Changes that changed nothing brings the gate back with the
  // review it was made on; the revise that shows it records which.
  const unchanged = unchangedChangeRequest(pd, content, stage, reviewClass);
  if (unchanged !== null && keptReview !== undefined) keptReview.rejection = unchanged.rejection;
  // Code Generation built side by side, every batch approved: its owner, the
  // batch checkpoint, already holds each Unit's review, so a review whose
  // written record is not on this machine keeps its recorded verdict.
  const batchesApproved = (): boolean =>
    autonomousSwarm && stage.slug === "code-generation" && constructionCheckpointGaps(pd, content, stage)?.length === 0;
  const receipts = unchanged?.receipts ?? freshReviewReceipts(pd, content, stage, { reviewClass, batchesApproved });
  observeChangeControl(pd, content, receipts);
  const perUnit =
    stage.for_each === "unit-of-work" &&
    !usesStageLevelPerUnitArtifacts(getField(content, "Scope"), content);
  // A Unit the person approved at its checkpoint as it was owes this stage no
  // recovery review either.
  const pendingRecoveryUnits = Array.from(receipts.unitPending)
    .filter(([unit, pending]) =>
      recoveryReviewOwed(pd, content, pending) && !approvedOverUnfinishedReview(pd, content, stage.slug, unit))
    .map(([unit]) => unit);
  const verificationFailedUnits = Array.from(receipts.unitPending)
    .filter(([, pending]) => pending.verificationFailed === true)
    .map(([unit]) => unit);
  if (
    receipts.stagePending?.verificationFailed === true ||
    verificationFailedUnits.length > 0
  ) {
    const unit = verificationFailedUnits.length === 1
      ? verificationFailedUnits[0]
      : undefined;
    const scope = verificationFailedUnits.length > 0
      ? ` for Unit${verificationFailedUnits.length === 1 ? "" : "s"} ${verificationFailedUnits.join(", ")}`
      : "";
    const iteration = unit === undefined
      ? receipts.stagePending?.iteration ?? 1
      : receipts.unitPending.get(unit)?.iteration ?? 1;
    const unitFlag = unit === undefined ? "" : ` --unit ${unit}`;
    const message =
      `${reviewerPreconditionPrefix(stage.slug, action)} because the recorded review${scope} ` +
      "could not be verified and the review must be run again. Retry the pending " +
      `request with \`${aidlcToolInvocation("log")} review --stage ${stage.slug}${unitFlag} --reviewer ` +
      `${reviewer} --iteration ${iteration} --retry-pending\`, then record the verdict ` +
      "with the same command plus `--verdict <READY|NOT-READY>`.";
    refuseStateGuard(pd, content, stage, {
      code: "REVIEW_EVIDENCE_MISSING",
      blockedAction: action,
      invariant: "A recorded review remains available and matches its completion.",
      userMessage: message,
      receipts,
      unit,
    });
  }
  // The person's own approval goes over a recovery review that never finished,
  // as over any other unfinished review, unless their team locks it.
  const heldRecoveryUnits = pendingRecoveryUnits.filter(
    (unit) => !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall, unit),
  );
  const stageRecoveryHeld = recoveryReviewOwed(pd, content, receipts.stagePending) &&
    !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall);
  if (stageRecoveryHeld || heldRecoveryUnits.length > 0) {
    const scope =
      heldRecoveryUnits.length > 0
        ? ` for Unit${heldRecoveryUnits.length === 1 ? "" : "s"} ${heldRecoveryUnits.join(", ")}`
        : "";
    const message =
      `${reviewerPreconditionPrefix(stage.slug, action)}: the recovery review${scope} ` +
        "is still in progress. Finish that review and record its result before " +
        "presenting the gate or completing the stage.";
    refuseStateGuard(pd, content, stage, {
      code: "REVIEW_RECOVERY_PENDING",
      blockedAction: action,
      invariant: "A pending recovery request receives its matching verdict.",
      userMessage: message,
      receipts,
      unit:
        heldRecoveryUnits.length === 1
          ? heldRecoveryUnits[0]
          : undefined,
    });
  }

  // Source-state equality composes with v2's bounded stale-receipt recovery.
  // The workspace-global newest-receipt reconciliation remains the outer
  // boundary; freshReviewReceipts additionally validates each modern unit
  // binding and applies newest-fresh-claimant shielding per path.
  const sourceFreshnessOff =
    process.env.AIDLC_SKIP_SOURCE_FRESHNESS === "1";
  const settledSwarm =
    perUnit &&
    settledSwarmForArtifactGuardOrError(
      pd,
      stage,
      content,
      action,
    );
  const resolutionForReconciliation = perUnit ? resolveBoltDag(pd) : null;
  const applicableReconciliationUnits =
    resolutionForReconciliation?.state === "ok"
      ? resolutionForReconciliation.units.filter(
          (unit) =>
            filterProducesByKind(
              stage.produces_kinds,
              stage.produces ?? [],
              resolutionForReconciliation.unitKinds?.get(unit) ?? null,
            ).length > 0,
        )
      : [];
  // A tightly bounded reconciliation handles the one intentional exception to
  // the global outer boundary: after an unclaimed addition is reverted, the
  // current baseline delta can be fully covered by fresh modern unit bindings
  // even though the newest workspace-global receipt saw the transient file.
  // Any legacy/missing/stale unit evidence or remaining unclaimed baseline delta
  // keeps the normal global-first refusal.
  let baselineChanged: Set<string> | null = null;
  let baselineUnclaimed: string[] | null = null;
  if (
    stage.workspace_requires === true &&
    receipts.sourceBaseline.state === "ready" &&
    receipts.currentSourceListing !== null
  ) {
    baselineChanged = new Set<string>();
    const baseline = recordedSourceListingUnderCurrentBoundary(
      withPlacesLinkedLate(pd, receipts.sourceBaseline.listing, receipts.currentSourceListing, applicableReconciliationUnits),
      receipts.currentSourceListing,
    );
    for (const [pathKey, oid] of baseline) {
      if (
        !sourceListingEntriesEqual(
          receipts.currentSourceListing.get(pathKey),
          oid,
        )
      ) {
        baselineChanged.add(pathKey);
      }
    }
    for (const pathKey of receipts.currentSourceListing.keys()) {
      if (!baseline.has(pathKey)) baselineChanged.add(pathKey);
    }
    const claimModels = [...receipts.freshUnitClaims.values()];
    baselineUnclaimed = unitClaimableSourceChanges(
      pd,
      stage.slug,
      baseline,
      baselineChanged,
      receipts.currentSourceListing,
      (pathKey) => claimModels.some((claims) => sourceClaimCovers(pathKey, claims)),
    ).paths;
  }
  const baselineReversionReconciled =
    receipts.sourceStale &&
    perUnit &&
    applicableReconciliationUnits.length > 0 &&
    applicableReconciliationUnits.every(
      (unit) =>
        receipts.unitVerdicts.has(unit) &&
        receipts.freshUnitClaims.has(unit) &&
        !receipts.unitStale.has(unit),
    ) &&
    baselineUnclaimed?.length === 0;
  const staleSource =
    stage.workspace_requires === true &&
    !sourceFreshnessOff &&
    !settledSwarm &&
    receipts.sourceStale &&
    !baselineReversionReconciled;
  // The person's own approval goes over the recovery review of that changed
  // source when it never finished, as at a stage with no source to review.
  const staleUnit = receipts.newestSourceUnit ?? undefined;
  const staleRecovery = staleUnit === undefined ? receipts.stagePending : receipts.unitPending.get(staleUnit);
  if (
    staleSource &&
    !(staleRecovery?.recovery === true && approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall, staleUnit))
  ) {
    // On a stage built Unit by Unit, a change no Unit's manifest claims is
    // named first: its way on (the Unit that made it lists the path and is
    // reviewed once more) is then the one recovery review, which the
    // stale-source line would spend without the claim. A path a Unit claims
    // whose review went stale stays with that Unit's review once more.
    // Already-[x] recovery checks no claims, and a spent recovery has no review
    // left to carry one.
    if (
      requireReceiptExistence &&
      applicableReconciliationUnits.length > 0 &&
      receipts.sourceStaleReason === "fingerprint-mismatch" &&
      receipts.sourceStaleProgress?.recoverySpent !== true &&
      baselineUnclaimed !== null &&
      baselineUnclaimed.length > 0
    ) {
      const manifests = applicableReconciliationUnits.map((unit) => readUnitSourceManifest(pd, stage.slug, unit));
      const claimedByNoUnit = baselineUnclaimed.filter((pathKey) =>
        !manifests.some((manifest) => manifest.ok && sourceClaimCovers(pathKey, manifest))
      );
      if (claimedByNoUnit.length > 0) unclaimedSourcePreconditionError(pd, stage, claimedByNoUnit);
    }
    staleSourcePreconditionError(
      pd,
      content,
      stage,
      reviewer,
      receipts,
      action,
    );
  }

  if (settledSwarm) {
    verifySettledSwarmSourceBinding(pd, stage, action);
    return;
  }

  // Already-[x] recovery skips only existence/cardinality and therefore every
  // attribution check that depends on a complete fresh-unit claim union. The
  // modern global binding was still compared above, preserving crash recovery.
  if (!requireReceiptExistence) return;

  noteVerdictNotFinished(receipts, stage.slug, personCall);
  const sawStageReview = receipts.stageVerdict !== null;
  const reviewedUnits = new Set(receipts.unitVerdicts.keys());

  if (!perUnit) {
    if (!sawStageReview) {
      if (approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall)) return;
      if (receipts.stageStale) {
        staleReviewPreconditionError(
          pd,
          content,
          stage,
          reviewer,
          receipts,
          action,
        );
      }
      reviewerPreconditionError(pd, content, stage, reviewer, receipts, action);
    }
    return;
  }

  const resolution = resolveBoltDag(pd);
  if (resolution.state === "malformed") {
    error(
      `${reviewerPreconditionPrefix(stage.slug, action)}: its per-unit review set cannot be ` +
        `resolved because unit-of-work-dependency.md is ${resolution.reason} ` +
        `(${resolution.detail}). Fix the fenced units block before ` +
        `${action === "complete" ? "completing" : "presenting the approval gate"}.`,
    );
  }
  let reviewUnits: string[];
  const noDagObserved = resolution.state === "none";
  if (noDagObserved) {
    if (receipts.mergedBoltUnits.size === 0) {
      if (!sawStageReview && !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall)) {
        reviewerPreconditionError(pd, content, stage, reviewer, receipts, action);
      }
      return;
    }
    if (sawStageReview) return;
    reviewUnits = [...receipts.mergedBoltUnits].sort();
  } else if (resolution.units.length === 0) {
    if (!sawStageReview && !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall)) {
      reviewerPreconditionError(pd, content, stage, reviewer, receipts, action);
    }
    return;
  } else {
    // A kind-pruned unit with no applicable produces[] never receives a stage
    // directive, so it cannot owe a review. If every unit is vacuous, no
    // stage-level fallback review is required. A unit skipped for this stage
    // (UNIT_SKIPPED) wrote nothing to review, the same way.
    const produces = stage.produces ?? [];
    const skipped = unitSkippedUnits(pd, stage.slug, undefined, content);
    reviewUnits = resolution.units.filter(
      (unit) =>
        !skipped.has(unit) &&
        filterProducesByKind(
          stage.produces_kinds,
          produces,
          resolution.unitKinds?.get(unit) ?? null,
        ).length > 0,
    );
  }
  if (reviewUnits.length === 0) return;

  // A Unit the person approved at its checkpoint as it was, over this
  // stage's review that did not finish, owes no verdict here either.
  const missing = reviewUnits.filter(
    (u) => !reviewedUnits.has(u) && !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall, u) &&
      !approvedOverUnfinishedReview(pd, content, stage.slug, u),
  );
  if (missing.length > 0) {
    if (noDagObserved) {
      const requestCommands = missing.flatMap((unit) => {
        if (
          receipts.unitStaleProgress.get(unit)?.recoverySpent === true
        ) {
          return [];
        }
        const pending = receipts.unitPending.get(unit);
        const iteration =
          pending?.iteration ??
          receipts.unitStaleProgress.get(unit)?.nextIteration ??
          (receipts.unitIterations.get(unit) ?? 0) + 1;
        const retry =
          pending?.state === "retry-required" ? " --retry-pending" : "";
        return [
          `\`${aidlcToolInvocation("log")} review --stage ${stage.slug} --unit ${unit} ` +
            `--reviewer ${reviewer} --iteration ${iteration}${retry}\``,
        ];
      });
      const recoverySpent = missing.filter(
        (unit) =>
          receipts.unitStaleProgress.get(unit)?.recoverySpent === true,
      );
      const guidance =
        requestCommands.length > 0
          ? `Run ${requestCommands.join(", then ")} to request the missing ` +
            "per-unit review, then record each verdict with the same command " +
            "plus `--verdict <READY|NOT-READY>`."
          : "";
      const exhausted =
        recoverySpent.length > 0
          ? ` Recovery was already spent for ${recoverySpent.join(", ")}. ` +
            recoveryGuidance(pd, content, stage.slug, spentUnit(recoverySpent)) +
            (requestChangesResetIsExecutable(content, stage.slug)
              ? " Only a human Request Changes decision resets that review attempt."
              : "")
          : "";
      error(
        `${reviewerPreconditionPrefix(stage.slug, action)}: merged Bolt ` +
          `unit${missing.length === 1 ? "" : "s"} ${missing.join(", ")} ` +
          `${missing.length === 1 ? "has" : "have"} no fresh recorded review. ` +
          guidance +
          exhausted,
      );
    }
    const stale = missing.filter((unit) => receipts.unitStale.has(unit));
    const neverReviewed = missing.filter((unit) => !receipts.unitStale.has(unit));
    const recoveryAvailable = stale.filter(
      (unit) => receipts.unitStaleProgress.get(unit)?.recoverySpent !== true,
    );
    const recoverySpent = stale.filter(
      (unit) => receipts.unitStaleProgress.get(unit)?.recoverySpent === true,
    );
    const guidance: string[] = [];
    if (recoveryAvailable.length > 0) {
      guidance.push(
        `For invalidated units with recovery available (${recoveryAvailable.join(", ")}), ` +
          `run \`${aidlcToolInvocation("log")} review --stage ${stage.slug} --unit <unit> --reviewer ` +
          `${reviewer} --iteration <next ordinal>\`, then record the verdict with ` +
          `the same command plus \`--verdict <READY|NOT-READY>\` and stop editing ` +
          `this stage's output documents, that unit's source-manifest.json, and `
          + `that unit's claimed source paths.`,
      );
    }
    if (recoverySpent.length > 0) {
      guidance.push(
        autonomousSwarm
          ? `For autonomous units whose recovery was already spent (${recoverySpent.join(", ")}), ` +
            `do not put them in --claimed or finalize/merge them. Halt and ask the ` +
            `human whether to restart each Bolt; on approval abort/discard the old ` +
            `Bolt and rerun the current swarm prepare step so the fresh Bolt ` +
            `attempt restores one review allowance.`
          : `For units whose recovery was already spent (${recoverySpent.join(", ")}), ` +
            `the one recovery review was already used and their output changed ` +
            `again. ${recoveryGuidance(pd, content, stage.slug, spentUnit(recoverySpent))}` +
            (requestChangesResetIsExecutable(content, stage.slug)
              ? " Only a human Request Changes decision resets the review attempt; " +
                "do not record that rejection on the human's behalf."
              : ""),
      );
    }
    if (neverReviewed.length > 0) {
      guidance.push(
        `For never-reviewed units (${neverReviewed.join(", ")}), run the normal ` +
          `\`${aidlcToolInvocation("log")} review --stage ${stage.slug} --unit <unit> --reviewer ` +
          `${reviewer} --iteration <next ordinal>\` request and record its verdict.`,
      );
    }
    error(
      `${reviewerPreconditionPrefix(stage.slug, action)} because ${missing.length} of ` +
        `${reviewUnits.length} applicable units do not have a current review from ${reviewer} ` +
        `(${missing.join(", ")}). Changed after review: ` +
        `${stale.length > 0 ? stale.join(", ") : "none"}. Not yet reviewed: ` +
        `${neverReviewed.length > 0 ? neverReviewed.join(", ") : "none"}. ` +
        guidance.join(" ")
    );
  }

  const attributionApplies =
    stage.workspace_requires === true && !sourceFreshnessOff && !settledSwarm;
  if (!attributionApplies) return;

  // Under relaxed or off, what changed outside the units is kept and said once;
  // only strict holds completion on it. A start record that cannot be read here
  // carries on as stageStartUncheckedLine says.
  const acceptsChanges = guardPolicyAcceptsChanges(pd, content);
  if (
    receipts.sourceBaseline.state === "unbindable" ||
    receipts.sourceBaseline.state === "invalid" ||
    receipts.sourceBaseline.state === "missing"
  ) {
    const notice = stageStartUncheckedLine(receipts.sourceBaseline.state, stage.name, acceptsChanges);
    if (notice !== null) {
      acceptOutsideUnitChanges(pd, content, {
        checkpoint: "review-receipt",
        stage: stage.slug,
        unit: null,
        changed: null,
        recorded: STAGE_START_UNAVAILABLE,
        current: "(not checked)",
        notice,
      });
      return;
    }
    error(stageStartHeldLine(receipts.sourceBaseline.state, stage, { lock: teamGuardPolicyLock(pd, content) }));
  }
  if (
    receipts.sourceBaseline.state === "ready" &&
    receipts.currentSourceListing !== null
  ) {
    const unclaimed = baselineUnclaimed ?? [];
    if (unclaimed.length > 0) {
      if (acceptsChanges) {
        const { rendered, more } = renderUnclaimedSource(unclaimed);
        const listing = receipts.currentSourceListing;
        const entries = unclaimed.map((key) => `${key}\t${listing.get(key) ?? "-"}`).join("\n");
        acceptOutsideUnitChanges(pd, content, {
          checkpoint: "review-receipt",
          stage: stage.slug,
          unit: null,
          changed: rendered,
          recorded: "(outside the units)",
          current: `sha256:${createHash("sha256").update(entries).digest("hex")}`,
          notice: `These files changed outside any unit's work in ${stage.name}: ${rendered.join(", ")}${more}. Kept them.`,
        });
        return;
      }
      unclaimedSourcePreconditionError(pd, stage, unclaimed);
    }
  }
}

function renderUnclaimedSource(unclaimed: string[]): { rendered: string[]; more: string } {
  const rendered = unclaimed.slice(0, 10).map((key) => {
    const separator = key.indexOf("\0");
    const repo = key.slice(0, separator);
    const path = key.slice(separator + 1);
    return inertPath(repo ? `${repo}/${path}` : path);
  });
  return { rendered, more: unclaimed.length > 10 ? ` and ${unclaimed.length - 10} more` : "" };
}

function unclaimedSourcePreconditionError(
  pd: string,
  stage: { slug: string; name: string },
  unclaimed: string[],
): never {
  const { rendered, more } = renderUnclaimedSource(unclaimed);
  // The person's line: what changed, and the three ways through, in their
  // words. The agent knows the mechanics (the stage file and the reviewer
  // protocol say how a manifest is written and a review recorded).
  error(
    `Refusing to complete "${stage.slug}": ${unclaimed.length} change${unclaimed.length === 1 ? "" : "s"} made during ${stage.name} ` +
      `that no Unit's review covers (${rendered.join(", ")}${more}). A Unit that made one of them lists the path ` +
      `in its source manifest and is reviewed once more; a change nobody meant is undone; ${notSourceWayThrough(pd, unclaimed)}.`,
  );
}

// The way through for a changed path that is not source, the same on every
// refusal that names changed paths. The registry that reaches a path is the
// one its walk reads (a recorded repo's or a recorded checkout's own folder),
// so such a path names that file.
function notSourceWayThrough(pd: string, keys: readonly string[]): string {
  const registries = sourceKeyRegistryFiles(pd, keys);
  const where = registries.length === 1 && registries[0] === ".aidlc-source-paths.json"
    ? ".aidlc-source-paths.json"
    : `the .aidlc-source-paths.json of the path's own folder (${registries.join(", ")})`;
  return "a path that is not source (a tool's cache, a build output, a folder that is not this project's code) " +
    `is left out of the source checks by naming it under "exclude" in ${where}`;
}

function staleSourcePreconditionError(
  pd: string,
  content: string,
  stage: {
    slug: string;
    phase: string;
    for_each?: string;
    reviewer?: string;
    review_artifact?: string;
    reviewer_max_iterations?: number;
    review_class?: "adversarial" | "advisory";
    workspace_requires?: boolean;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
  },
  reviewer: string,
  receipts: ReturnType<typeof freshReviewReceipts>,
  action: ReviewerPreconditionAction,
): never {
  const slug = stage.slug;
  const recoverySpent =
    receipts.sourceStaleProgress?.recoverySpent === true;
  const reason = receipts.sourceStaleReason;
  if (reason === "boundary-unbindable") {
    const message =
      `Refusing to complete "${slug}": the reviewed source boundary could not be ` +
        "fingerprinted, so this is not evidence that application source changed. " +
        `${sourceBoundaryRepairStep()}, then ` +
        `record a fresh review by ${reviewer}. ${recoveryGuidance(pd, content, slug)}` +
        (recoverySpent && requestChangesResetIsExecutable(content, slug)
          ? " Only a human Request Changes decision resets the review attempt; do not " +
            "record that rejection on the human's behalf."
          : "");
    refuseStateGuard(pd, content, stage, {
      code: "SOURCE_BOUNDARY_UNBINDABLE",
      blockedAction: action,
      invariant: "Reviewed source is bound to a reproducible workspace boundary.",
      userMessage: message,
      receipts,
    });
  }
  if (reason === "source-unreadable") {
    const message =
      `Refusing to complete "${slug}": the project source could not be read on this machine to ` +
        `check it against the review by ${reviewer}; nothing is known to have changed. Run ` +
        `\`${entrySkillInvocation()} --doctor\`, which names the path that could not be read, fix that ` +
        "path, then try again.";
    refuseStateGuard(pd, content, stage, {
      code: "SOURCE_REVIEW_STALE",
      blockedAction: action,
      invariant: "The current source remains covered by reviewer evidence.",
      userMessage: message,
      receipts,
    });
  }
  // What moved since the review: a path that is not source (a test run's
  // cache) is left out by the exclude, and the review then still holds.
  const changed = receipts.sourceChangedKeys;
  const whatChanged = changed !== null && changed.length > 0
    ? ` What changed: ${renderChangedPaths(renderSourcePathKeys(changed))}; ${notSourceWayThrough(pd, changed)}.`
    : "";
  if (recoverySpent) {
    const message =
      `Refusing to complete "${slug}": the workspace source changed again after ` +
        `the one recovery review by ${reviewer} (source-fingerprint mismatch).${whatChanged} ` +
        syncFolderClause(pd) +
        `${recoveryGuidance(pd, content, slug)} ` +
        (requestChangesResetIsExecutable(content, slug)
          ? "Only a human Request Changes decision resets the review attempt; do not " +
            "record that rejection on the human's behalf."
          : "");
    refuseStateGuard(pd, content, stage, {
      code: "SOURCE_RECOVERY_SPENT",
      blockedAction: action,
      invariant: "The current source remains covered by the bounded review attempt.",
      userMessage: message,
      receipts,
    });
  }
  const message =
    `Cannot complete "${slug}" because the project source changed after ${reviewer} ` +
      `reviewed it.${whatChanged} ${syncFolderClause(pd)}Ask ${reviewer} to review the current ` +
      `source once more and record the verdict, or revert the source change, then try again.`;
  // On a per-unit stage the review that covered the source is the newest
  // Unit's, so the one recovery review is that Unit's.
  const reviewUnit = receipts.newestSourceUnit ?? undefined;
  refuseStateGuard(pd, content, stage, {
    code: "SOURCE_REVIEW_STALE",
    blockedAction: action,
    invariant: "The current source remains covered by reviewer evidence.",
    userMessage: message,
    ...(reviewUnit ? { reviewUnit } : {}),
    receipts,
  });
}

function verifyPipelineLinkPrecondition(
  pd: string,
  stage: {
    slug: string;
    name: string;
    mode?: string;
    lead_agent: string;
    support_agents: string[];
  },
  // The person's approval is in hand: once the links are in, the same approve
  // applies it.
  approval = false,
): void {
  if (
    stage.mode !== "pipeline" ||
    resolveProjectFlag("AIDLC_DISABLE_ENSEMBLE_EVIDENCE", process.env, pd) === "1"
  ) {
    return;
  }
  const evidence = pipelineLinkEvidence(pd, stage);
  if (evidence.missing.length === 0) return;
  const owed = owedPipelineLinks(pipelineLinkRecord(pd, stage, evidence, false));
  const content = readStateFile(pd);
  const gateOpen = parseCheckboxes(content).find((entry) => entry.slug === stage.slug)
    ?.state === "awaiting-approval";
  // The sentence is also the agent's way on (evaluateGuardRefusal's
  // dispatch-pipeline-links), so it names the links: `next` at an open gate
  // prints the ask alone.
  const message =
    `Cannot complete "${stage.slug}" because these pipeline handoffs have not been ` +
      `recorded for the current run: ${owed.missing}. ` +
      pipelineLinkWayOn(pd, stage.slug, {
        owed,
        gateOpen,
        ...(approval ? { approval: "the same approve command again" } : {}),
      });
  refuseStateGuard(pd, content, stage, {
    code: "PIPELINE_EVIDENCE_MISSING",
    blockedAction: "complete",
    invariant: "Every required pipeline handoff is recorded in the current attempt.",
    userMessage: message,
  });
}

function staleReviewPreconditionError(
  pd: string,
  content: string,
  stage: {
    slug: string;
    phase: string;
    for_each?: string;
    reviewer?: string;
    review_artifact?: string;
    reviewer_max_iterations?: number;
    review_class?: "adversarial" | "advisory";
    workspace_requires?: boolean;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
  },
  reviewer: string,
  receipts: ReturnType<typeof freshReviewReceipts>,
  action: ReviewerPreconditionAction = "complete",
): never {
  const slug = stage.slug;
  const written = receipts.stageWrittenPaths.length > 0
    ? ` Files written after that review: ${renderChangedPaths(receipts.stageWrittenPaths)}.`
    : "";
  const recoverySpent =
    receipts.stageStaleProgress?.recoverySpent === true;
  if (recoverySpent) {
    const message =
      `${reviewerPreconditionPrefix(slug, action)}: this stage's output document ` +
        `changed again after the one recovery review by ${reviewer}.${written} ${syncFolderClause(pd)}` +
        recoveryGuidance(pd, content, slug) +
        (requestChangesResetIsExecutable(content, slug)
          ? " Only a human Request Changes decision resets the review attempt; do not " +
            "record that rejection on the human's behalf."
          : "");
    refuseStateGuard(pd, content, stage, {
      code: "ARTIFACT_RECOVERY_SPENT",
      blockedAction: action,
      invariant: "The current output remains covered by the bounded review attempt.",
      userMessage: message,
      receipts,
    });
  }
  const message =
    `${reviewerPreconditionPrefix(slug, action)} because an output document changed after ` +
      `${reviewer} reviewed it.${written} ${syncFolderClause(pd)}Run ` +
      `one recovery review pass with \`${aidlcToolInvocation("log")} review --stage ${slug} ` +
      `--reviewer ${reviewer} --iteration <next ordinal>\`, then record the verdict ` +
      `with the same command plus \`--verdict <READY|NOT-READY>\`. After that ` +
      `review, stop editing this stage's output documents. If the recovery pass was already ` +
      `spent: ${recoveryGuidance(pd, content, slug)} Only a human Request Changes decision ` +
      `resets the review attempt. Do not record a rejection ` +
      `on the human's behalf.`;
  refuseStateGuard(pd, content, stage, {
    code: "ARTIFACT_REVIEW_STALE",
    blockedAction: action,
    invariant: "The current output remains covered by reviewer evidence.",
    userMessage: message,
    receipts,
  });
}

function reviewerPreconditionError(
  pd: string,
  content: string,
  stage: {
    slug: string;
    phase: string;
    for_each?: string;
    reviewer?: string;
    review_artifact?: string;
    reviewer_max_iterations?: number;
    review_class?: "adversarial" | "advisory";
    workspace_requires?: boolean;
    produces?: string[];
    optional_produces?: string[];
    produces_kinds?: Record<string, string[]>;
  },
  reviewer: string,
  receipts: ReturnType<typeof freshReviewReceipts>,
  action: ReviewerPreconditionAction = "complete",
): never {
  const slug = stage.slug;
  const pending = receipts.stagePending;
  if (pending?.state === "retry-required") {
    const message =
      `${reviewerPreconditionPrefix(slug, action)} because the review request is still ` +
      "waiting for a verifiable recorded result. Run " +
      `\`${aidlcToolInvocation("log")} review --stage ${slug} --reviewer ${reviewer} --iteration ` +
      `${pending.iteration} --retry-pending\`, then record the verdict with the same ` +
      "command plus `--verdict <READY|NOT-READY>`.";
    refuseStateGuard(pd, content, stage, {
      code: "REVIEW_EVIDENCE_MISSING",
      blockedAction: action,
      invariant: "A pending review request receives a verifiable recorded result.",
      userMessage: message,
      receipts,
    });
  }
  // A request whose outputs or source changed is requested again at its own pass.
  const ordinal = pending?.state === "outstanding" ? String(pending.iteration) : "<next ordinal>";
  if (action === "present-approval-gate") {
    const message =
      `Cannot present "${slug}" for approval because ${reviewer} has not reviewed the ` +
        `current output. Apply any fixes first, then request the review with ` +
        `\`${aidlcToolInvocation("log")} review --stage ${slug} --reviewer ${reviewer} --iteration ` +
        `${ordinal}\` and record its verdict with the same command plus ` +
        `\`--verdict <READY|NOT-READY>\`. After recording the verdict, do not edit ` +
        `this stage's output documents; include suggestions from a READY review in the ` +
        `approval summary instead.`;
    refuseStateGuard(pd, content, stage, {
      code: "REVIEW_EVIDENCE_MISSING",
      blockedAction: action,
      invariant: "Reviewer-bearing stages have current terminal review evidence.",
      userMessage: message,
      receipts,
    });
  }
  const message =
    `Cannot complete "${slug}" because ${reviewer} has not reviewed the current output. ` +
      `Apply any fixes first, then request the review with \`${aidlcToolInvocation("log")} review --stage ` +
      `${slug} --reviewer ${reviewer} --iteration ${ordinal}\` and record its verdict ` +
      `with the same command plus \`--verdict <READY|NOT-READY>\`. After recording the ` +
      `verdict, do not edit this stage's output documents; include suggestions from a ` +
      `READY review in the approval summary instead.`;
  refuseStateGuard(pd, content, stage, {
    code: "REVIEW_EVIDENCE_MISSING",
    blockedAction: action,
    invariant: "Reviewer-bearing stages have current terminal review evidence.",
    userMessage: message,
    receipts,
  });
}

function reviewRecoverySpentInCurrentAttempt(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
): boolean {
  if (!stage.reviewer) return false;
  const autonomousSwarm = isAutonomousSwarmStage(pd, content, stage);
  const reviewClass = autonomousSwarm
    ? stage.review_class ?? "adversarial"
    : resolveReviewClass(
        stage.review_class ?? "adversarial",
        getField(content, "Scope") ?? "",
        content,
      );
  if (reviewClass === "none") return false;
  const receipts = freshReviewReceipts(pd, content, stage, { reviewClass });
  if (receipts.sourceRecoverySpent) return true;
  if (receipts.sourceStaleProgress?.recoverySpent === true) return true;
  if (receipts.stageStaleProgress?.recoverySpent === true) return true;
  for (const progress of receipts.unitStaleProgress.values()) {
    if (progress.recoverySpent) return true;
  }
  return false;
}

function handleAdvance(
  args: string[],
  inheritedValidationWarning?: string,
  personCall?: PersonApproval,
): void {
  // Keep only the positional <completed-slug> [<next-slug>]; any flags are
  // filtered out so they are not misread as the next slug.
  const positional = args.filter((a) => !a.startsWith("--"));
  if (positional.length < 1)
    error("Usage: aidlc-state.ts advance <completed-slug> [<next-slug>]");
  const completedSlug = positional[0];

  const pd = resolveProjectDir(projectDir);
  // Per-stage token/cost rollup - computed BEFORE withAuditLock opens (a ledger
  // read, never transcript I/O, and try/caught so it never blocks a completion).
  // "Before emitAudit" is not far enough: emitAudit runs UNDER the held lock, so
  // the read must happen above the lock. Merged into STAGE_COMPLETED's fields
  // inside the arrow below. {} when no ledger exists (non-Claude harness, or a
  // Claude session that never folded) - the event is then unchanged.
  const usageFields = stageRollupFields(pd, completedSlug);
  // C2b lost-update safety: the whole read→decide→emit-audit→write critical
  // section runs under one audit lock so the next-stage derivation, the 5 audit
  // rows, and the state write all commit atomically against a single snapshot
  // (decide-inside-lock). emitAudit detects the held lock and uses the unlocked
  // append variant, so audit + state land together (audit-first). The replay
  // guard's early `return` exits the arrow cleanly; the lock releases in
  // withAuditLock's finally.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  // Look up stage data
  const completedStage = findStageBySlug(completedSlug);
  if (!completedStage) error(`Unknown stage: ${completedSlug}`);

  // Scope is authoritative for deriving next stage — refuse silent "feature"
  // fallback when the state file is missing or corrupted. Adversarial finding.
  const scope = getField(content, "Scope");
  if (!scope) {
    error(
      `State file has no Scope field. Refusing to advance - fix the state file first.`
    );
  }
  if (!validScopes().has(scope)) {
    error(
      `State file has invalid Scope "${scope}". Valid scopes: ${[...validScopes()].join(", ")}.`
    );
  }

  // Slug validation — `advance <slug>` is a post-gate-approval transition.
  // The caller must have just finished <completedSlug>. Silently accepting
  // any slug (even ones unrelated to the current state) would mutate
  // unrelated stages and emit bogus events.
  //
  // Accept two shapes cleanly:
  //   1. completedSlug matches `Current Stage` (normal post-approve flow);
  //   2. completedSlug is already `[x]` (idempotent replay / approve-first).
  // Anything else errors.
  const completedCbBefore = parseCheckboxes(content).find(
    (c) => c.slug === completedSlug
  );
  const currentStageField = getField(content, "Current Stage");
  const matchesCurrent = completedSlug === currentStageField;
  const alreadyMarkedCompleted = completedCbBefore?.state === "completed";
  const stageCompletedAlreadyAudited =
    alreadyMarkedCompleted && hasStageAuditEvent(pd, "STAGE_COMPLETED", completedSlug);
  if (!matchesCurrent && !alreadyMarkedCompleted) {
    error(
      `Cannot advance "${completedSlug}": Current Stage is "${currentStageField}" and "${completedSlug}" is ${
        completedCbBefore?.state ?? "unknown"
      }. Pass the slug that's actually active, or use 'skip' / 'complete-workflow'.`
    );
  }

  // If next-slug was not provided, derive it from the scope AND state file.
  // The state file's EXECUTE/SKIP suffix (set by handleInit with Greenfield
  // overrides) and per-stage checkbox state take precedence over the
  // scope-mapping.json defaults.
  let nextSlug: string;
  if (positional.length >= 2) {
    nextSlug = positional[1];
    // Validate the caller-supplied next slug is in scope AND not already
    // SKIP-stamped in the state file. Symmetric with single-arg form.
    const stateOverrides = parseStateStageSuffixes(content);
    const nextAction =
      stateOverrides.get(nextSlug) ??
      loadScopeMapping()[scope]?.stages[nextSlug];
    if (nextAction === "SKIP") {
      error(
        `Cannot advance to "${nextSlug}": stage is SKIP for scope "${scope}" (or state file). Pick the next EXECUTE stage or use 'skip'.`
      );
    }
  } else {
    const next = nextInScopeStage(completedSlug, scope, content);
    if (!next) {
      error(
        `No next in-scope stage after "${completedSlug}" for scope "${scope}". ` +
          `Use 'complete-workflow' if this was the final stage.`
      );
    }
    nextSlug = next.slug;
  }
  const nextStage = findStageBySlug(nextSlug);
  if (!nextStage) error(`Unknown stage: ${nextSlug}`);

  // Idempotency guard — if completedSlug is already [x] AND nextSlug has
  // already left pending with Current Stage pointing at it, this is a replay.
  // Skip the whole emission block and exit cleanly, rather than doubling
  // STAGE_STARTED / PHASE_COMPLETED / PHASE_VERIFIED / PHASE_STARTED.
  // Adversarial finding: the previous alreadyMarkedCompleted guard only
  // suppressed STAGE_COMPLETED; phase events still doubled.
  // The next stage counts as already-started in ANY of its post-start gate
  // states — in-progress, awaiting-approval, revising. Matching only
  // in-progress let a stale replay demote a gate-held `[?]`/`[R]` next stage
  // back to `[-]` and re-emit STAGE_STARTED.
  const nextCbBefore = parseCheckboxes(content).find(
    (c) => c.slug === nextSlug
  );
  const nextAlreadyStarted =
    nextCbBefore?.state === "in-progress" ||
    nextCbBefore?.state === "awaiting-approval" ||
    nextCbBefore?.state === "revising";
  const isReplay =
    alreadyMarkedCompleted &&
    stageCompletedAlreadyAudited &&
    nextAlreadyStarted &&
    currentStageField === nextSlug;
  if (isReplay) {
    printLine(
      JSON.stringify({
        completed: completedSlug,
        started: nextSlug,
        replay: true,
        timestamp: isoTimestamp(),
      })
    );
    return;
  }

  // A true replay above is already fully applied and remains idempotent. A
  // crash-window partial approval does not satisfy all replay predicates, so it
  // still reaches the shared admission chain (reviewer evidence always; the
  // artifact, summary, and pipeline guards when THIS advance is the completion).
  admitStageAction(pd, content, completedStage, {
    action: "complete",
    entrypoint: "advance",
    ...(personCall ? { personCall } : {}),
  });

  // Detect phase boundary (for PHASE_COMPLETED/VERIFIED/STARTED emissions)
  const crossesPhaseBoundary = completedStage.phase !== nextStage.phase;

  // 1. Mark completed-slug → [x] (idempotent)
  content = setCheckbox(content, completedSlug, "completed");

  // 2. Mark next-slug → [-]
  content = setCheckbox(withStageProgressRow(content, nextSlug), nextSlug, "in-progress");

  // 3. Update fields
  const nextAfterNext = nextInScopeStage(nextSlug, scope, content);
  const timestamp = isoTimestamp();

  content = setField(content, "Current Stage", nextStage.slug);
  content = setField(content, "Lifecycle Phase", nextStage.phase.toUpperCase());
  content = setField(content, "Next Stage", nextAfterNext ? nextAfterNext.slug : "none");
  content = setField(content, "In Progress", nextStage.slug);
  content = setField(content, "Active Agent", nextStage.lead_agent);
  content = setField(content, "Status", "Running");
  content = setField(content, "Last Updated", timestamp);
  content = setField(content, "Last Completed Stage", completedSlug);
  content = setField(content, "Next Action", `Execute ${nextStage.name}`);

  // Sync Completed counter to actual [x] count
  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));

  // Phase Progress rows mirror the boundary events emitted below: the
  // completed phase's row flips to Verified and the entered phase's to Active,
  // in the same state write. Display-only (routing reads Lifecycle Phase and
  // the checkboxes), but without the flip the section holds its initial values
  // forever and contradicts the checkboxes underneath it.
  if (crossesPhaseBoundary) {
    content = setPhaseProgress(content, completedStage.phase, "Verified");
    content = setPhaseProgress(content, nextStage.phase, "Active");
  }

  const validationFields =
    !alreadyMarkedCompleted || !stageCompletedAlreadyAudited
      ? stageValidationAuditFields(pd, completedStage, content)
      : {};
  const validationWarning =
    inheritedValidationWarning ?? validationFields[VALIDATION_WARNING_FIELD];

  // 4. Atomic audit emission — audit-first, then state write.
  // If audit fails, throw before touching state (writeStateFile below is skipped).
  try {
    // Emit STAGE_COMPLETED only if approve didn't already emit it.
    if (!alreadyMarkedCompleted || !stageCompletedAlreadyAudited) {
      emitAudit(pd, "STAGE_COMPLETED", {
        Stage: completedSlug,
        ...validationFields,
        Details: `Stage ${completedStage.name} completed`,
        ...usageFields,
      });
    }
    if (crossesPhaseBoundary) {
      emitAudit(pd, "PHASE_COMPLETED", {
        "From phase": completedStage.phase,
        "To phase": nextStage.phase,
        "Stages completed": String(completedCount),
      });
      emitAudit(pd, "PHASE_VERIFIED", {
        "Phase boundary": `${completedStage.phase} → ${nextStage.phase}`,
      });
      emitAudit(pd, "PHASE_STARTED", {
        Phase: nextStage.phase,
        Scope: scope,
      });
    }
    emitAudit(pd, "STAGE_STARTED", {
      Stage: nextSlug,
      Agent: nextStage.lead_agent,
      ...answerModeStageStartedFields(pd),
      ...(nextStage.workspace_requires
        ? sourceBaselineAuditFields(pd, nextSlug)
        : {}),
    });
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);

  printLine(
    JSON.stringify({
      completed: completedSlug,
      started: nextSlug,
      phase: nextStage.phase.toUpperCase(),
      phase_boundary: crossesPhaseBoundary,
      completed_count: completedCount,
      next_after: nextAfterNext ? nextAfterNext.slug : null,
      already_completed: alreadyMarkedCompleted,
      memory_path: relativeMemoryPath(nextStage.phase, nextStage.slug, relativeRecordDir(pd)),
      timestamp,
      ...(validationWarning ? { warnings: [validationWarning] } : {}),
    })
  );
  });
}

function handleFinalize(args: string[]): void {
  // Keep <completed-slug> positional; any flags are filtered out.
  const positional = args.filter((a) => !a.startsWith("--"));
  if (positional.length < 1)
    error("Usage: aidlc-state.ts finalize <completed-slug>");
  const completedSlug = positional[0];

  const pd = resolveProjectDir(projectDir);
  // C2b lost-update safety: read→decide→write under one lock (no audit here).
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  const completedStage = findStageBySlug(completedSlug);
  if (!completedStage) error(`Unknown stage: ${completedSlug}`);

  // Artifact guard. finalize also marks a stage [x], so it is a completing
  // transition that must not rubber-stamp. The shared admission chain guards only
  // when the slug is not already [x] (an idempotent re-finalize already passed
  // it), and runs before any mutation so a refusal leaves state untouched.
  admitStageAction(pd, content, completedStage, {
    action: "complete",
    entrypoint: "finalize",
  });

  // 1. Mark completed
  content = setCheckbox(content, completedSlug, "completed");

  // 2. Sync Completed counter to actual [x] count
  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));

  // 3. Look up next in-scope stage. Refuse silent fallback on missing/invalid
  // Scope — matches handleAdvance's stance. Adversarial: pre-Phase-11 code
  // silently used "feature" when Scope was absent, hiding state-file corruption.
  const scope = getField(content, "Scope");
  if (!scope) {
    error(
      `State file has no Scope field. Refusing to finalize - fix the state file first.`
    );
  }
  if (!validScopes().has(scope)) {
    error(
      `State file has invalid Scope "${scope}". Valid scopes: ${[...validScopes()].join(", ")}.`
    );
  }
  // Thread the live state content into BOTH walks so per-stage EXECUTE/SKIP
  // suffix overrides (a recomposed plan) and prior [x]/[S] checkboxes are
  // honoured - the same threading handleAdvance does. Without
  // it these two calls project the next move from the STATIC scope grid and
  // route around any recompose flip.
  const nextStage = nextInScopeStage(completedSlug, scope, content);
  const nextAfterNext = nextStage ? nextInScopeStage(nextStage.slug, scope, content) : null;
  const timestamp = isoTimestamp();

  // 4. Update state fields (but do NOT mark next stage [-] or set In Progress)
  if (nextStage) {
    content = setField(content, "Current Stage", nextStage.slug);
    content = setField(content, "Next Stage", nextAfterNext ? nextAfterNext.slug : "none");
    content = setField(content, "Lifecycle Phase", nextStage.phase.toUpperCase());
    content = setField(content, "Active Agent", nextStage.lead_agent);
    // Phase Progress boundary flip - mirrors handleAdvance's. finalize moves
    // the cursor without emitting phase events, but the display rows must
    // still track the phase the cursor now sits in.
    if (completedStage.phase !== nextStage.phase) {
      content = setPhaseProgress(content, completedStage.phase, "Verified");
      content = setPhaseProgress(content, nextStage.phase, "Active");
    }
  } else {
    content = setField(content, "Current Stage", "none");
    content = setField(content, "Next Stage", "none");
    content = setField(content, "Status", "Completed");
    content = setField(content, "In Progress", "none");
    // No next stage: the workflow is done - the final phase is Verified.
    content = setPhaseProgress(content, completedStage.phase, "Verified");
  }
  content = setField(content, "Last Completed Stage", completedSlug);
  content = setField(content, "Last Updated", timestamp);
  content = setField(content, "Next Action", nextStage ? `Resume from ${nextStage.name}` : "Workflow complete");

  writeStateFile(pd, content);
  printLine(
    JSON.stringify({
      completed: completedSlug,
      completed_count: completedCount,
      next_stage: nextStage?.slug || "none",
      phase: nextStage?.phase.toUpperCase() || completedStage.phase.toUpperCase(),
      timestamp,
    })
  );
  });
}

function handleCompleteWorkflow(
  args: string[],
  inheritedValidationWarning?: string,
  personCall?: PersonApproval,
): void {
  // Keep <completed-slug> positional and distinct from the --reason value.
  // --reason takes a value, so its argument is excluded from positionals too.
  const reasonIdx = args.indexOf("--reason");
  const reasonValueIdx = reasonIdx !== -1 ? reasonIdx + 1 : -1;
  const positional = args.filter(
    (a, i) => !a.startsWith("--") && i !== reasonValueIdx,
  );
  if (positional.length < 1)
    error("Usage: aidlc-state.ts complete-workflow <completed-slug> [--reason <text>]");
  const completedSlug = positional[0];

  // Optional --reason flag for recording why the workflow completed early
  let reason: string | undefined;
  if (reasonIdx !== -1 && reasonIdx + 1 < args.length) {
    reason = args[reasonIdx + 1];
  }

  const pd = resolveProjectDir(projectDir);
  const stageUsageFields = stageRollupFields(pd, completedSlug);
  const workflowUsageFields = workflowRollupFields(pd);
  // C2b lost-update safety: read→decide→emit-audit (4 rows)→write under one
  // lock so the 4 audit rows and the completion state commit atomically against
  // a single snapshot (audit-first / decide-inside-lock). emitAudit uses the
  // unlocked variant because the lock is held.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  const completedStage = findStageBySlug(completedSlug);
  if (!completedStage) error(`Unknown stage: ${completedSlug}`);

  // If the slug is already [x], approve already emitted STAGE_COMPLETED —
  // skip re-emission to avoid duplicates. Matches handleAdvance's
  // alreadyMarkedCompleted guard.
  const alreadyMarkedCompleted =
    parseCheckboxes(content).find((c) => c.slug === completedSlug)?.state ===
    "completed";
  const stageCompletedAlreadyAudited =
    alreadyMarkedCompleted && hasStageAuditEvent(pd, "STAGE_COMPLETED", completedSlug);

  // Artifact guard (issue #366). complete-workflow marks the FINAL stage [x], so
  // it is a completing transition too. Guard only when the slug is not already
  // [x]: approve delegates here AFTER marking the slug [x] and running the guard
  // itself, so this skips the double-check on that path while still refusing a
  // direct `complete-workflow <active-slug>` that never produced artifacts. Runs
  // before any mutation so a refusal leaves state untouched.
  admitStageAction(pd, content, completedStage, {
    action: "complete",
    entrypoint: "complete-workflow",
    ...(personCall ? { personCall } : {}),
  });

  // 1. Mark completed
  content = setCheckbox(content, completedSlug, "completed");

  // 2. Sync Completed counter
  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));

  // 3. Update all fields atomically for workflow completion
  const timestamp = isoTimestamp();
  content = setField(content, "Status", "Completed");
  content = setField(content, "Last Updated", timestamp);
  content = setField(content, "Last Completed Stage", completedSlug);
  content = setField(content, "In Progress", "none");
  content = setField(content, "Next Stage", "none");
  content = setField(content, "Next Action", "Workflow complete");
  // Phase Progress: workflow completion is the final phase's boundary - its
  // row flips to Verified alongside the PHASE_COMPLETED/PHASE_VERIFIED pair
  // emitted below (the advance-side flip only fires on stage->stage
  // boundaries, so the last phase would otherwise stay Active forever).
  content = setPhaseProgress(content, completedStage.phase, "Verified");

  // 4. Atomic audit emissions. Refuse silent fallback — matches handleAdvance.
  const scope = getField(content, "Scope");
  if (!scope) {
    error(
      `State file has no Scope field. Refusing to complete workflow - fix the state file first.`
    );
  }
  if (!validScopes().has(scope)) {
    error(
      `State file has invalid Scope "${scope}". Valid scopes: ${[...validScopes()].join(", ")}.`
    );
  }
  const validationFields =
    !alreadyMarkedCompleted || !stageCompletedAlreadyAudited
      ? stageValidationAuditFields(pd, completedStage, content)
      : {};
  const validationWarning =
    inheritedValidationWarning ?? validationFields[VALIDATION_WARNING_FIELD];
  try {
    if (!alreadyMarkedCompleted || !stageCompletedAlreadyAudited) {
      emitAudit(pd, "STAGE_COMPLETED", {
        Stage: completedSlug,
        ...validationFields,
        Details: `Final stage ${completedStage.name} completed`,
        ...stageUsageFields,
      });
    }
    emitAudit(pd, "PHASE_COMPLETED", {
      "From phase": completedStage.phase,
      "To phase": "(end)",
      "Stages completed": String(completedCount),
    });
    emitAudit(pd, "PHASE_VERIFIED", {
      "Phase boundary": `${completedStage.phase} → end`,
    });
    const workflowFields: Record<string, string> = {
      Scope: scope,
      Details: `Scope: ${scope}, ${completedCount} stages completed`,
      ...workflowUsageFields,
    };
    if (reason) workflowFields.Reason = reason;
    emitAudit(pd, "WORKFLOW_COMPLETED", workflowFields);
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  // Intent status lifecycle: terminal completion flips the active intent's
  // registry row to "complete". This is the determinism (field write) gated by
  // the human-confirmed completion that drove complete-workflow here — never an
  // automatic inference from state, so a crashed run never self-completes. Runs
  // under the workspace lock already held (every intents.json mutation takes the
  // sentinel bucket). No-op for the legacy flat record (no registry row).
  const completedSelection = resolveWorkflowSelection(pd);
  const completedIntentDir = completedSelection.intent;
  if (completedIntentDir) {
    updateIntentStatus(
      pd,
      completedIntentDir,
      "complete",
      completedSelection.space,
    );
  }
  printLine(
    JSON.stringify({
      completed: completedSlug,
      completed_count: completedCount,
      status: "Completed",
      reason: reason || null,
      timestamp,
      ...(validationWarning ? { warnings: [validationWarning] } : {}),
    })
  );
  });
}

// --- New gate/approve/reject/skip/revise/resume/reuse-artifact commands (state-machine refactor #50) ---

// Helper: get the current state of a specific slug
function getSlugState(content: string, slug: string): CheckboxState | null {
  const checkboxes = parseCheckboxes(content);
  const match = checkboxes.find((c) => c.slug === slug);
  return match ? match.state : null;
}

function validateSlugInState(
  content: string,
  slug: string,
  expected: CheckboxState | CheckboxState[]
): void {
  const actual = getSlugState(content, slug);
  if (actual === null) error(`Stage not found in state file: ${slug}`);
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(actual)) {
    error(
      `Stage ${slug} is in state '${actual}' but command requires one of: ${allowed.join(", ")}`
    );
  }
}

interface TeamGateContext {
  unit: string;
  scope: UnitGateScope;
  stages: NonNullable<ReturnType<typeof findStageBySlug>>[];
  skipped?: string[];
}

function teamGateContext(
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  args: string[],
  explicitProjectDir?: string,
): TeamGateContext | null {
  const unit = getFlagValue(args, "--unit")?.trim();
  if (!isTeamUnitOwnership(content)) {
    if (unit) {
      error("--unit gate decisions require Unit Ownership: team.");
    }
    return null;
  }
  if (stage.phase !== "construction" || stage.for_each !== "unit-of-work") {
    if (unit) {
      error(
        `Stage "${stage.slug}" is not a per-unit Construction stage; team unit gates do not apply.`,
      );
    }
    return null;
  }
  if (!unit) {
    error(
      `Unit Ownership: team requires --unit <name> for gate decisions on "${stage.slug}".`,
    );
  }
  const unitError = validateUnitName(unit);
  if (unitError) error(unitError);
  const pd = explicitProjectDir ?? resolveProjectDir(projectDir);
  validateLiveUnitScope(pd, unit);
  const resolution = resolveBoltDag(pd);
  if (resolution.state !== "ok" || !resolution.units.includes(unit)) {
    error(`Unit "${unit}" is not in the authoritative unit DAG.`);
  }
  const { scope, stages } = teamUnitGateStages(pd, content, stage, unit);
  if (scope === "per-stage") {
    return { unit, scope, stages };
  }
  const final = stages[stages.length - 1];
  if (!final || final.slug !== stage.slug) {
    error(
      `Unit-end gate for "${unit}" must be reported against the final per-unit stage ` +
        `"${final?.slug ?? "unknown"}", not "${stage.slug}".`,
    );
  }
  // The gate covers the stages this Unit ran: one skipped for it (UNIT_SKIPPED
  // in the current attempt) owes no artifacts and no review, and Request
  // Changes must not reopen it, as a construction checkpoint's gate leaves out
  // a stage skipped for every Unit. The final stage, where the gate sits,
  // stays in its stages and is named skipped (GATE_SKIPPED_STAGES_FIELD).
  const skipped = stages.filter((entry) => unitSkippedUnits(pd, entry.slug, undefined, content).has(unit));
  return {
    unit,
    scope: "unit-end",
    stages: stages.filter((entry) => entry === final || !skipped.includes(entry)),
    skipped: skipped.filter((entry) => entry === final).map((entry) => entry.slug),
  };
}

function applicableUnitProduces(
  pd: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  unit: string,
): string[] {
  let required = stage.produces ?? [];
  if (stage.produces_kinds !== undefined) {
    const resolution = resolveBoltDag(pd);
    if (resolution.state === "ok" && resolution.unitKinds !== null) {
      required = filterProducesByKind(
        stage.produces_kinds,
        required,
        resolution.unitKinds.get(unit) ?? null,
      );
    }
  }
  return required;
}

function verifyReviewerPreconditionForUnit(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  unit: string,
  action: ReviewerPreconditionAction,
  personCall?: PersonApproval,
): void {
  if (!stage.reviewer) return;
  const reviewClass = resolveReviewClass(
    stage.review_class ?? "adversarial",
    getField(content, "Scope") ?? "",
    content,
  );
  if (reviewClass === "none") return;
  // The same governed checkpoint as the stage-level verifier, for one Unit.
  const receipts = freshReviewReceipts(pd, content, stage, { reviewClass });
  observeChangeControl(pd, content, receipts);
  noteVerdictNotFinished(receipts, stage.slug, personCall, unit);
  if (action === "present-approval-gate") sayEditedReview(pd, content, stage, unit);
  if (!receipts.unitVerdicts.has(unit) && !approvableUnfinishedReview(pd, content, receipts, stage.slug, personCall, unit)) {
    const message =
      `Refusing gate for unit "${unit}" of "${stage.slug}": no fresh ` +
      `REVIEW_COMPLETED receipt from ${stage.reviewer} is recorded for this unit.`;
    refuseStateGuard(pd, content, stage, {
      code: "REVIEW_EVIDENCE_MISSING",
      blockedAction: action,
      invariant: "Reviewer-bearing Units have current terminal review evidence.",
      userMessage: message,
      unit,
      receipts,
    });
  }
}

// A step no Unit records receipts for at its stage is done from its documents,
// as the walk reads it (unitReceiptsRequired), once it is approved: its
// approval on record, or the one this gate asks for when the step is the
// gate's own. A step with nothing approved still needs its receipt.
function stepDoneByApproval(pd: string, content: string, slug: string, context: TeamGateContext): boolean {
  if (unitReceiptsRequired(content, unitLifecycleReceiptsInUse(pd, slug))) return false;
  return slug === context.stages.at(-1)?.slug || unitGateStatus(pd, slug, context.unit, "per-stage") === "approved";
}

function verifyTeamUnitGateEvidence(
  pd: string,
  content: string,
  context: TeamGateContext,
  action: ReviewerPreconditionAction = "present-approval-gate",
  personCall?: PersonApproval,
): void {
  for (const stage of context.stages) {
    // Only Code Generation, where the unit-end gate sits, can be skipped here:
    // it stays in the gate's stages for pin's Gate Stages match, and a stage
    // the Unit skipped owes no files, completion or review.
    if (
      applicableUnitProduces(pd, stage, context.unit).length === 0 ||
      unitSkippedUnits(pd, stage.slug, undefined, content).has(context.unit)
    ) continue;
    const missing = missingUnitArtifacts(pd, stage, context.unit);
    if (missing.length > 0) {
      const message =
        `Refusing gate for unit "${context.unit}" of "${stage.slug}": required ` +
        `artifacts are missing (${missing.join(", ")}). Write them, then run the same report again.`;
      refuseStateGuard(pd, content, stage, {
        code: "REQUIRED_ARTIFACTS_MISSING",
        blockedAction: action,
        invariant: "Every applicable Unit output exists before certification.",
        userMessage: message,
        unit: context.unit,
      });
    }
    if (!unitCompletedReceipts(pd, stage.slug).has(context.unit) && !stepDoneByApproval(pd, content, stage.slug, context)) {
      const message =
        `Refusing gate for unit "${context.unit}" of "${stage.slug}": no current ` +
        "UNIT_COMPLETED receipt is recorded.";
      refuseStateGuard(pd, content, stage, {
        code: "UNIT_COMPLETION_MISSING",
        blockedAction: action,
        invariant: "The Unit lifecycle is complete in the current attempt.",
        userMessage: message,
        unit: context.unit,
      });
    }
    const summary = checkSummaryConfirmationEvidence(pd, stage, {
      stateContent: content,
      unit: context.unit,
    });
    observeChangeControl(pd, content, summary);
    if (!summary.ok) {
      refuseStateGuard(pd, content, stage, {
        code: "SUMMARY_EVIDENCE_INVALID",
        blockedAction: action,
        invariant:
          "Generated Unit outputs descend from current human-backed summary confirmation.",
        userMessage: summary.message,
        unit: context.unit,
        summaryCoverage: summary.summaryCoverage,
      });
    }
    verifyReviewerPreconditionForUnit(
      pd,
      content,
      stage,
      context.unit,
      action,
      personCall,
    );
    if (stage.workspace_requires) verifyStageArtifacts(pd, stage, action, personCall !== undefined);
  }
}

function verifyTeamUnitGatePipelinePrecondition(
  pd: string,
  context: TeamGateContext,
): void {
  for (const stage of context.stages) {
    verifyPipelineLinkPrecondition(pd, stage);
  }
}

export type GuardPreflightAction =
  | "present-approval-gate"
  | "revise"
  | "complete"
  | "review-request";

export type GuardPreflightResult =
  | { executable: true }
  | {
      executable: false;
      refusal: GuardRefusal;
      attempt: GuardAttemptState;
      resources: string[];
    };

export type StageAdmissionOptions = {
  action: Exclude<GuardPreflightAction, "review-request">;
  unit?: string;
  entrypoint?: "approve" | "advance" | "finalize" | "complete-workflow";
  // The person's own approval (gate opening for it, or approve itself).
  personCall?: PersonApproval;
  // Filled when the gate opens on the review a Request Changes that changed
  // nothing was made on (unchangedChangeRequest).
  keptReview?: KeptReview;
};

export interface KeptReview {
  rejection?: AuditShardEvent;
}

function verifyConstructionCheckpointPrecondition(
  pd: string,
  stateContent: string,
  stage: StageEntry,
  action: StageAdmissionOptions["action"],
): void {
  if (artifactGuardDisabled(pd)) return;
  const gaps = constructionCheckpointGaps(pd, stateContent, stage);
  // A change to an approved Unit's work its Guard Policy accepted, made after
  // its checkpoint and not said yet, is recorded and said once here.
  if (gaps !== null) observeChangeControl(pd, stateContent, approvedUnitChanges(pd, stateContent));
  if (gaps === null || gaps.length === 0) return;
  refuseStateGuard(pd, stateContent, stage, {
    code: "CONSTRUCTION_CHECKPOINTS_MISSING",
    blockedAction: action,
    invariant: "Every applicable Construction checkpoint is approved before stage certification.",
    userMessage:
      `${reviewerPreconditionPrefix(stage.slug, action === "complete" ? "complete" : "present-approval-gate")} ` +
      `because these Construction checkpoints are not approved: ${gaps.join(", ")}. ` +
      `Run \`${aidlcToolInvocation("orchestrate")} next\` and complete each Unit/batch checkpoint ` +
      `through its directive (\`${aidlcToolInvocation("bolt")} checkpoint --action verify\` then ` +
      `\`checkpoint --action approve\`, or \`${aidlcToolInvocation("bolt")} swarm-checkpoint\`); ` +
      "do not report or approve the stage directly.",
  });
}

// THE guard chain for a lifecycle action, listed once. The enforcing handlers
// call it before they change state; the router calls it (through
// guardPreflight) before it runs the handler. Both see the same immutable
// snapshot and the same refusal, so a guard added here is a guard at both
// sites. Refusals throw StateGuardRefusalError; structural refusals throw
// StateCommandError; either unwinds to the caller unchanged.
function admitStageAction(
  pd: string,
  stateContent: string,
  stage: StageEntry,
  options: StageAdmissionOptions,
): void {
  // One admission shares a source observation across its review accounting.
  // An admission that enforces takes its own: gate-start/revise run sensors
  // outside the audit lock, then admit again inside the transaction, and that
  // second admission must see source changes made during dispatch or waiting
  // for the lock. The router's preflight changes nothing, so it joins the
  // routing command's observation rather than walking the tree again.
  withWorkspaceSourceStateCache(() => {
    assertWorkflowNotArchived(stateContent, options.entrypoint ?? options.action);
    if (options.unit !== undefined) {
      const team = teamGateContext(
        stateContent,
        stage,
        ["--unit", options.unit],
        pd,
      );
      if (team !== null) {
        verifyTeamUnitGateEvidence(
          pd,
          stateContent,
          team,
          options.action === "complete" ? "complete" : "present-approval-gate",
          options.personCall,
        );
        if (options.action !== "complete") {
          verifyTeamUnitGatePipelinePrecondition(pd, team);
        }
        return;
      }
    }

    if (options.action !== "complete") {
      verifyGateOpeningGuards(pd, stateContent, stage, options.personCall, options.keptReview);
      verifyConstructionCheckpointPrecondition(pd, stateContent, stage, options.action);
      return;
    }

    const alreadyCompleted =
      parseCheckboxes(stateContent).find((entry) => entry.slug === stage.slug)
        ?.state === "completed";
    if (options.entrypoint === "approve") {
      verifyStageArtifacts(pd, stage, "complete", options.personCall !== undefined);
      verifySummaryConfirmationPrecondition(pd, stateContent, stage);
      verifyPipelineLinkPrecondition(pd, stage, true);
      verifyReviewerPrecondition(pd, stateContent, stage, "complete", true, options.personCall);
      if (!alreadyCompleted) {
        verifyConstructionCheckpointPrecondition(pd, stateContent, stage, options.action);
      }
      return;
    }
    // A true replay is already fully applied and stays idempotent. A crash-window
    // partial approval still reaches the source comparison: already-[x] recovery
    // may lack review receipts, but any modern source binding still has to match.
    verifyReviewerPrecondition(
      pd,
      stateContent,
      stage,
      "complete",
      !alreadyCompleted,
      options.personCall,
    );
    if (!alreadyCompleted) {
      verifyStageArtifacts(pd, stage);
      verifySummaryConfirmationPrecondition(pd, stateContent, stage);
      verifyPipelineLinkPrecondition(pd, stage);
      verifyConstructionCheckpointPrecondition(pd, stateContent, stage, options.action);
    }
  }, !changeControlPreflight);
}

// The router's view of admitStageAction: the same call, with the two throw
// kinds turned into a verdict. A structural refusal is "cannot decide here" and
// fails open to the real command, which will refuse with the full message.
export function guardPreflight(
  pd: string,
  stateContent: string,
  stage: StageEntry,
  options: {
    action: GuardPreflightAction;
    unit?: string;
    entrypoint?: "approve" | "advance" | "finalize" | "complete-workflow";
    personApproves?: boolean;
  },
): GuardPreflightResult {
  if (options.action === "review-request") {
    // Review request authority is owned by aidlc-log, whose admission is
    // evaluated at routing time from the same reducer (summaryRefusalForRouting
    // and the recovery-spent branch in the per-unit wave); nothing to add here.
    return { executable: true };
  }
  changeControlPreflight = true;
  try {
    admitStageAction(pd, stateContent, stage, {
      action: options.action,
      ...(options.unit !== undefined ? { unit: options.unit } : {}),
      ...(options.entrypoint ? { entrypoint: options.entrypoint } : {}),
      ...(options.personApproves ? { personCall: { unfinishedReviews: [] } } : {}),
    });
    return { executable: true };
  } catch (error) {
    if (error instanceof StateGuardRefusalError) {
      return {
        executable: false,
        refusal: error.refusal,
        attempt: error.attempt,
        resources: error.resourceFingerprints,
      };
    }
    return { executable: true };
  } finally {
    changeControlPreflight = false;
  }
}

// What the gate asked the person to decide (#2098), recorded on the gate-open
// row so the record alone answers "what did they approve, and on what evidence":
// the stage Approve continues to, the digest of the review brief the agent
// rendered for this gate, the latest result of every applicable check per
// declared artifact, and the decisions the artifacts left to the person.
// Record-only: nothing here can stop a gate; whatever cannot be read says so.
type GateStage = NonNullable<ReturnType<typeof findStageBySlug>>;

function gateAskFields(
  pd: string,
  stage: GateStage,
  content: string,
  unit: string | undefined,
  listedTogether: readonly string[],
): Record<string, string> {
  const fields: Record<string, string> = {};
  try {
    const next = nextInScopeStage(listedTogether.at(-1) ?? stage.slug, getField(content, "Scope") ?? "", content);
    fields["Next Stage"] = next ? next.slug : "none";
  } catch {
    fields["Next Stage"] = "none";
  }
  try {
    const digest = latestGateBriefDigest(pd, stage, unit);
    fields["Brief Digest"] = digest === null ? "none" : `sha256:${digest}`;
  } catch {
    fields["Brief Digest"] = "none";
  }
  try {
    fields["Sensor State"] = sensorStateAtGate(pd, stage, unit ?? null);
  } catch {
    fields["Sensor State"] = "none";
  }
  try {
    Object.assign(fields, openDecisionsFields(pd, stage, unit ?? null));
  } catch {
    fields["Open Decisions"] = "0";
  }
  if (stage.workspace_requires) Object.assign(fields, sourceWorkFields());
  // The gate's own question record (aidlc-questions.ts): what it shows is the
  // brief rendered for it and the documents it is about.
  let outputs: string | null = null;
  try {
    outputs = reviewArtifactFingerprint(pd, stage, unit, { stateContent: content });
  } catch {
    outputs = null;
  }
  Object.assign(fields, askedQuestionFields(pd, {
    type: "gate",
    shows: questionShows([fields["Brief Digest"], outputs ?? "none"]),
  }));
  return fields;
}

// The gate already open, shown again: its question's id for the step, and a
// QUESTION_SHOWN row when this chat had not seen it. Record-only.
function openGateQuestionId(pd: string, slug: string, unit: string | null): string | null {
  try {
    const open = gateQuestion(pd, slug, unit);
    if (open === null) return null;
    const shown = shownAgainFields(pd, open.id, commandChat(pd));
    if (shown !== null) emitAudit(pd, "QUESTION_SHOWN", shown);
    return open.id;
  } catch {
    return null;
  }
}

// Where the review-brief CLI keeps the renderings it printed for this gate.
export function gateBriefsDir(pd: string, stage: { slug: string; for_each?: string }, unit: string | undefined): string {
  const scope = stage.for_each === "unit-of-work" && unit !== undefined ? join("units", unit) : "stage";
  return join(engineDir(pd), "reviews", stage.slug, scope, "briefs");
}

function latestGateBriefDigest(pd: string, stage: GateStage, unit: string | undefined): string | null {
  const latest = join(gateBriefsDir(pd, stage, unit), "latest.json");
  if (!existsSync(latest)) return null;
  const parsed = JSON.parse(readFileSync(latest, "utf-8")) as { digest?: unknown };
  return typeof parsed.digest === "string" && /^[0-9a-f]{64}$/.test(parsed.digest) ? parsed.digest : null;
}

// The latest terminal result of every applicable sensor for every declared
// artifact on disk, from the audit shards (latestSensorResults); nothing is
// re-fired here. A failure keeps what the gate row and the spoken line need
// (the findings count and the detail file); a pass, a check that could not run
// or a check that never ran is its `id@path` key with its state, in the order
// the gate row spells them. A check that could not run is also kept for the
// spoken line, and so is one that fires on the stage's writes (the code it
// writes, never a declared output) whose latest row on a file still there is
// could-not-run: at a Unit's gate, that Unit's writes only.
type LatestCheckResults = {
  failed: Array<{ id: string; rel: string; findings: string; detail: string | null; failedOutputs: string | null }>;
  couldNotRun: Array<{ id: string; rel: string }>;
  rest: string[];
};
function latestCheckResults(pd: string, stage: GateStage, unit: string | null = null): LatestCheckResults {
  const results: LatestCheckResults = { failed: [], couldNotRun: [], rest: [] };
  const sensors = stage.sensors_applicable ?? [];
  if (sensors.length === 0) return results;
  const paths = declaredOutputsForGate(pd, stage, unit);
  const latest = latestSensorResults(readAuditShardEvents(pd), stage.slug);
  const declared = new Set<string>();
  for (const sensor of sensors) {
    for (const { outputPath: path } of gateSensorOutputs(sensor, paths, stage.slug)) {
      const rel = relative(pd, path).split(sep).join("/");
      const key = `${sensor.id}@${rel}`;
      declared.add(key);
      const result = latest.get(key);
      if (result === undefined) results.rest.push(`${key}=not-run`);
      else if (result.kind === "passed") results.rest.push(`${key}=passed`);
      else if (result.kind === "could-not-run") {
        results.rest.push(`${key}=could-not-run`);
        results.couldNotRun.push({ id: sensor.id, rel });
      } else results.failed.push({ id: sensor.id, rel, findings: result.findings, detail: result.detail, failedOutputs: result.failedOutputs });
    }
  }
  const onWrites = new Set(sensors.flatMap((sensor) => (sensor.fire_on === "gate" ? [] : [sensor.id])));
  for (const [key, result] of latest) {
    if (declared.has(key) || result.kind !== "could-not-run" || !onWrites.has(result.id)) continue;
    if (unit !== null && stage.for_each === "unit-of-work" && result.unit !== unit) continue;
    if (!existsSync(isAbsolute(result.output) ? result.output : join(pd, result.output))) continue;
    results.couldNotRun.push({ id: result.id, rel: result.output });
  }
  return results;
}

// The declared outputs a gate speaks for: every unit's at a stage gate, and one
// Unit's at that Unit's own gate, so a team's Unit is neither told about a
// sibling's nor recorded, at its gate or its approval, as deciding on them.
function declaredOutputsForGate(pd: string, stage: GateStage, unit: string | null): string[] {
  const paths = existingDeclaredArtifactPaths(pd, stage);
  if (unit === null || stage.for_each !== "unit-of-work") return paths;
  const rec = recordDir(pd);
  if (rec === null) return paths;
  const stateContent = readStateFile(pd);
  if (usesStageLevelPerUnitArtifacts(getField(stateContent, "Scope"), stateContent)) return paths;
  let unitDir = join(rec, "construction", unit, stage.slug);
  try {
    unitDir = realpathSync(unitDir);
  } catch {
    return [];
  }
  return paths.filter((path) => pathIsWithin(unitDir, path));
}

// The gate-open row's field: `id@path=passed|failed(<n>) [detail: <path>]|could-not-run|not-run`
// for the declared outputs, failures first, at most 20 entries spelled out.
function sensorStateAtGate(pd: string, stage: GateStage, unit: string | null): string {
  // Spelled out here, not at module level: this file runs its command before
  // later module-level declarations are initialized.
  const SENSOR_STATE_MAX_ENTRIES = 20;
  const { failed, rest } = latestCheckResults(pd, stage, unit);
  const entries = [
    ...failed.map((f) => `${f.id}@${f.rel}=failed(${f.findings})${f.detail ? ` [detail: ${f.detail}]` : ""}`),
    ...rest,
  ];
  if (entries.length === 0) return "none";
  const shown = entries.slice(0, SENSOR_STATE_MAX_ENTRIES);
  const more = entries.length - shown.length;
  return `${shown.join("; ")}${more > 0 ? `; +${more} more` : ""}`;
}

// Where a failing check's findings are, said to the person: the file's name,
// or at a codekb stage, whose files share their names across repositories,
// `<repo>/<file>` for the first file the fire's row names (its `Failed outputs`,
// written by the sensor dispatcher as "a, b and N more") and how many more.
function failedCheckWhere(stage: GateStage, rel: string, failedOutputs: string | null): string {
  if (!KNOWN_CODEKB_STAGES.has(stage.slug)) return basename(rel);
  const repoFile = (path: string): string => path.split("/").slice(-2).join("/");
  if (failedOutputs === null) return repoFile(rel);
  const tail = / and (\d+) more$/.exec(failedOutputs);
  const listed = (tail ? failedOutputs.slice(0, tail.index) : failedOutputs).split(", ").filter((p) => p !== "");
  const others = listed.length - 1 + (tail ? Number(tail[1]) : 0);
  if (listed.length === 0) return repoFile(rel);
  return others > 0
    ? `${repoFile(listed[0])} and ${others} other file${others === 1 ? "" : "s"}`
    : repoFile(listed[0]);
}

// What the person hears when a gate opens, or is shown again, while a check
// still fails on a declared output (#2201): one line per failing check, in
// plain words, at most three lines and then a count; then one line, however
// many, for the checks that could not run (their script crashed or did not
// start, so they checked nothing). The orchestrator carries them in the gate
// reply's `narration`, beside what the stage produced, which every harness's
// agent says to the person with the approval question. `details` are the
// detail files of every failing check, for the agent alone: the sensors protocol has
// it correct from them when the person asks, and without their names it listed
// the sensors folder for the newest, a shell line that can stop for the
// person. Nothing is re-fired; a check that passed later, or never ran, says
// nothing, and an unreadable record says nothing about the checks. A team's
// Unit gate speaks for that Unit's outputs and writes only.
export function failedCheckReport(
  pd: string,
  stage: GateStage,
  unit: string | null = null,
): { lines: string[]; details: string[] } {
  let failed: LatestCheckResults["failed"];
  let couldNotRun: LatestCheckResults["couldNotRun"];
  try {
    // Sensors the person switched off, the scope leaves off, or the project
    // recorded a bypass for say nothing: a check that will not run again is not
    // held against the gate. The environment's switch is not read here (an
    // empty environment, as plan approval reads its own switch): it stops
    // checks from running in that process, not the record from being read.
    const stateContent = readStateFile(pd);
    if (resolveCeremony("sensors", getField(stateContent, "Scope"), stateContent, {}, pd).value === "off") {
      return { lines: [], details: [] };
    }
    ({ failed, couldNotRun } = latestCheckResults(pd, stage, unit));
  } catch {
    return { lines: [], details: [] };
  }
  const lines = failedCheckLines(stage, failed);
  const details = [...new Set(failed.flatMap((f) => f.detail === null ? [] : [f.detail]))];
  if (couldNotRun.length > 0) {
    const checks = [...new Set(couldNotRun.map(({ id }) => checkName(id)))];
    const files = [...new Set(couldNotRun.map(({ rel }) => rel))];
    const who = checks.length === 1
      ? `The ${checks[0]}`
      : checks.length === 2
        ? `The ${checks[0]} and the ${checks[1]}`
        : `${checks.length} checks`;
    const others = files.length - 1;
    const where = `${failedCheckWhere(stage, files[0], null)}${others > 0 ? ` and ${others} other file${others === 1 ? "" : "s"}` : ""}`;
    lines.push(`${who} could not run on ${where}.`);
  }
  return { lines, details };
}

export function failedCheckNotices(pd: string, stage: GateStage, unit: string | null = null): string[] {
  return failedCheckReport(pd, stage, unit).lines;
}

/** Where the findings of the failing checks are, for the agent: the review hand-off's words and the gate's. */
export function findingsInSentence(files: readonly string[]): string {
  return `The findings are in ${files.join(", ")}.`;
}

function checkName(id: string): string {
  return id.endsWith("check") ? id : `${id} check`;
}

// One line per failing check, at most three and then a count: the gate's
// words, and the completion step's.
function failedCheckLines(
  stage: GateStage,
  failed: ReadonlyArray<{ id: string; rel: string; findings: string; failedOutputs: string | null }>,
): string[] {
  const FAILED_CHECK_LINES = 3;
  const lines = failed.slice(0, FAILED_CHECK_LINES).map(({ id, rel, findings, failedOutputs }) => {
    const count = /^\d+$/.test(findings) ? `${findings} finding${findings === "1" ? "" : "s"}` : "findings";
    return `The ${checkName(id)} reports ${count} in ${failedCheckWhere(stage, rel, failedOutputs)}.`;
  });
  const more = failed.length - lines.length;
  if (more > 0) lines.push(`${more} more check${more === 1 ? " reports" : "s report"} findings on this stage's outputs.`);
  return lines;
}

// The stage's advisory gate checks run when its documents are written and
// handed on, before their review, so the agent fixes its own slips and the
// gate says only what is left. The hand-offs every harness shares: the review
// request (`log review`, through the `completion-checks` command) and, when no
// review took them first, the report that opens the gate. The first of them in an attempt fires each check
// on the scope's documents; when one reports findings, the hand-off records
// nothing and this is the agent's step, with the same command to run again.
// Its own fires end the hold, so the next call goes on. The gate fires every
// check again when it opens, and a blocking check stays the gate's alone. A
// check that could not run holds nothing. Null lets the hand-off go on.
export function completionChecksStep(
  pd: string,
  slug: string,
  unit: string | null,
  again: string,
  handOff: "review" | "approval",
): string | null {
  const stage = findStageBySlug(slug);
  if (!stage) return null;
  let stateContent: string;
  try {
    stateContent = readStateFile(pd);
  } catch {
    return null;
  }
  // The switch as the gate's own fire reads it, the environment's included.
  if (resolveCeremony("sensors", getField(stateContent, "Scope"), stateContent).value === "off") return null;
  const advisory = (stage.sensors_applicable ?? []).filter((sensor) =>
    sensor.fire_on === "gate" && sensor.default_severity !== "blocking"
  );
  if (advisory.length === 0) return null;
  // A gate the engine approves itself has no reader for advisory evidence (the
  // gate's rule); a team's Unit is a person's gate. A swarm worker's checkout
  // leaves its checks to the stage gate in the main checkout.
  const teamUnit = unit !== null && isTeamUnitOwnership(stateContent);
  if (!teamUnit && isAutonomousConstructionGate(stateContent, stage, pd)) return null;
  if (swarmWorkerWorktreeMeta(pd) !== null) return null;
  if (!requiredOutputsWritten(pd, stage, unit, stateContent)) return null;
  const paths = declaredOutputsForGate(pd, stage, unit);
  if (paths.length === 0) return null;

  const view = reviewAttemptWindow(pd, stateContent, stage);
  const floor = view.floorIdx >= 0 ? view.events[view.floorIdx] : null;
  const inAttempt = (row: AuditShardEvent): boolean => floor === null || attemptEventDefinitelyBefore(floor, row);
  // At the gate's report, a review asked for in this attempt was the hand-off:
  // its documents may be frozen by its receipt.
  if (
    handOff === "approval" &&
    view.events.some((row) =>
      row.event === "REVIEW_REQUESTED" && auditBlockField(row.block, "Stage") === slug &&
      (unit === null || auditBlockField(row.block, "Unit") === unit) && inAttempt(row)
    )
  ) return null;
  // Compared as canonical paths: a row spells its output from the project
  // folder as given (or as `<project-dir>/...` when the canonical path lies
  // outside that spelling, under a symlink or junction), and the hold must end
  // on its own fires whatever the spelling.
  const canonical = (path: string | null): string | null => {
    if (path === null) return null;
    try {
      return realpathSync(resolveAuditProjectPath(pd, path));
    } catch {
      return null;
    }
  };
  const pairs = new Set(advisory.flatMap((sensor) =>
    gateSensorOutputs(sensor, paths, stage.slug).map((fire) => `${sensor.id}@${canonical(fire.outputPath)}`)
  ));
  const firedInAttempt = view.allEvents.some((row) =>
    row.event === "SENSOR_FIRED" && auditBlockField(row.block, "Stage slug") === slug && inAttempt(row) &&
    pairs.has(`${auditBlockField(row.block, "Sensor ID")}@${canonical(auditBlockField(row.block, "Output path"))}`)
  );
  if (firedInAttempt) return null;

  const { failedFires } = fireGateSensors(pd, stage, stateContent, undefined, true, {
    sensorIds: new Set(advisory.map((sensor) => sensor.id)),
    paths,
    unit,
  });
  if (failedFires.length === 0) return null;
  const fired = new Set(failedFires);
  const failed = readAuditShardEvents(pd).filter((row) =>
    row.event === "SENSOR_FAILED" && fired.has(auditBlockField(row.block, "Fire id") ?? "")
  ).map((row) => ({
    id: auditBlockField(row.block, "Sensor ID") ?? "",
    rel: auditBlockField(row.block, "Output path") ?? "",
    findings: auditBlockField(row.block, "Findings count") ?? "?",
    failedOutputs: auditBlockField(row.block, "Failed outputs"),
    detail: auditBlockField(row.block, "Detail path"),
  }));
  if (failed.length === 0) return null;
  const details = [...new Set(failed.flatMap((f) => f.detail === null ? [] : [f.detail]))];
  // The run again does not check again, so the step says so: an agent that
  // read it as a re-check told the person the checks passed.
  const next = handOff === "review"
    ? "it records the review request without checking again, and the gate checks again and says what is left."
    : "it opens the gate, which checks again and says what is left.";
  return `Before the ${handOff}, this stage's checks ran on its documents. ${failedCheckLines(stage, failed).join(" ")} ` +
    `${findingsInSentence(details)} Fix what is yours in those documents, then run \`${again}\` again: ${next}`;
}

// Whether every required output of the scope (the stage's, or one Unit's) is
// on disk: before that the review request or the gate refuses as it always
// has, and the checks wait for the documents.
function requiredOutputsWritten(pd: string, stage: GateStage, unit: string | null, stateContent: string): boolean {
  try {
    if (unit === null || usesStageLevelPerUnitArtifacts(getField(stateContent, "Scope"), stateContent)) {
      return inspectRequiredArtifactInstances(pd, stage, { stateContent }).ok;
    }
    return missingUnitArtifacts(pd, stage, unit).length === 0;
  } catch {
    return false;
  }
}

// What the person asked to leave out of a build (#1342), said once with the
// approval: the `Deferred` items in the gate's traceability.json files (the
// stage writes one per Unit, a Unit's gate reads its own). A stage that builds
// no code says nothing (its `Deferred` means a later stage covers the item).
// Said with Sensors off too: it is the record, not a check.
export function leftOutNotice(pd: string, stage: GateStage, unit: string | null = null): string | null {
  if (stage.workspace_requires !== true) return null;
  try {
    return leftOutLine(declaredOutputsForGate(pd, stage, unit).filter((path) => basename(path) === "traceability.json"));
  } catch {
    return null;
  }
}

// Which Units a per-Unit stage that runs for every Unit (Code Generation) has
// not finished, said by the stage that reads its work first (#3531): its
// `requires_stage` names it, so a stage after it does not say it again.
// Counted from the files the stage's Validation Basis records
// (unitInputGaps). A design stage runs for a Unit only when its condition
// holds, so a Unit without its documents is the plan, not a gap, and is not
// said. Said with the gate, and with an approval that opened the gate in the
// same step. A per-Unit gate, or nothing missing, says nothing. Said with
// Sensors off too: it is the record, not a check.
export function unitsWithoutInputsNotice(pd: string, stage: GateStage, unit: string | null = null): string | null {
  if (unit !== null || isPerUnitStage(stage)) return null;
  try {
    const gaps = unitInputGaps(pd, stage, readStateFile(pd)).filter((gap) =>
      gap.missing.length > 0 && (stage.requires_stage ?? []).includes(gap.producer) &&
      findStageBySlug(gap.producer)?.execution === "ALWAYS");
    if (gaps.length === 0) return null;
    const and = (names: readonly string[]): string =>
      names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    const units = (names: readonly string[]): string => `unit${names.length === 1 ? "" : "s"} ${and(names)}`;
    const stageName = stageLabel(stage, stage.slug) ?? stage.slug;
    // What the record backs: the stage has not finished for them, so some of
    // their work may not be there (a Unit can have its source but not its
    // summary).
    return gaps.map(({ producer, missing }) => {
      const from = stageLabel(findStageBySlug(producer), producer) ?? producer;
      return `${from} has not finished for ${units(missing)}, so ${missing.length === 1 ? "its" : "their"} code ` +
        `may be missing from ${stageName}.`;
    }).join(" ");
  } catch {
    return null;
  }
}

// A stage artifact may list the decisions only the person can make in a fenced
// `aidlc-decisions` block (yaml: `decisions:` then `- id: <id>` items, with
// `decision:`, `owner:` and `blocking:` beside each). The gate records the ids;
// Approve records them as accepted open. A block the engine cannot read is
// recorded as such and stops nothing: the block is optional.
function openDecisionsFields(pd: string, stage: GateStage, unit: string | null): Record<string, string> {
  const DECISIONS_FENCE = /```aidlc-decisions[^\n]*\n([\s\S]*?)```/g;
  const ids: string[] = [];
  const unreadable: string[] = [];
  for (const path of declaredOutputsForGate(pd, stage, unit)) {
    const text = readFileSync(path, "utf-8");
    for (const match of text.matchAll(DECISIONS_FENCE)) {
      const parsed = parseDecisionsBlock(match[1]);
      if (parsed === null) unreadable.push(basename(path));
      else ids.push(...parsed);
    }
  }
  if (unreadable.length > 0) return { "Open Decisions": `unreadable (${[...new Set(unreadable)].join(", ")})` };
  const unique = [...new Set(ids)];
  return unique.length === 0
    ? { "Open Decisions": "0" }
    : { "Open Decisions": String(unique.length), Decisions: unique.join(", ") };
}

function parseDecisionsBlock(body: string): string[] | null {
  const lines = body.split(/\r?\n/).map((line) => line.replace(/\s+$/, "")).filter((line) => line.trim() !== "");
  if (lines.length === 0 || lines[0].trim() !== "decisions:") return null;
  const ids: string[] = [];
  for (const line of lines.slice(1)) {
    const item = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line);
    if (item) {
      ids.push(item[1]);
      continue;
    }
    if (!/^\s+(decision|owner|blocking):\s*\S/.test(line)) return null;
  }
  return ids.length === 0 ? null : ids;
}

// The brief the person decided on: the agent renders it after the gate row is
// written (the protocol's order), so the gate-open row usually says none and the
// approval row carries the digest of the rendering kept at decision time.
function briefDigestField(pd: string, stage: GateStage, unit: string | undefined): Record<string, string> {
  try {
    const digest = latestGateBriefDigest(pd, stage, unit);
    return { "Brief Digest": digest === null ? "none" : `sha256:${digest}` };
  } catch {
    return { "Brief Digest": "none" };
  }
}

// Approve continues with every open decision accepted as it stands: the ids the
// gate-open row listed, carried onto the approval row.
function decisionsAcceptedOpenField(pd: string, slug: string, unit: string | undefined): Record<string, string> {
  try {
    const open = readAuditShardEvents(pd).filter((row) =>
      row.event === "STAGE_AWAITING_APPROVAL" && auditBlockField(row.block, "Stage") === slug &&
      (unit === undefined || auditBlockField(row.block, "Unit") === unit)).at(-1);
    const decisions = open === undefined ? null : auditBlockField(open.block, "Decisions");
    return decisions === null ? {} : { "Decisions Accepted Open": decisions };
  } catch {
    return {};
  }
}

function teamGateFields(
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  context: TeamGateContext,
): Record<string, string> {
  return {
    Stage: stage.slug,
    Unit: context.unit,
    "Gate Scope": context.scope,
    "Gate Stages": context.stages.map((entry) => entry.slug).join(","),
    ...(context.skipped?.length ? { [GATE_SKIPPED_STAGES_FIELD]: context.skipped.join(",") } : {}),
    ...claimAttemptFields(resolveProjectDir(projectDir), context.unit),
  };
}

// checkpoint-checks --unit <unit> --kind <unit|skeleton> --stages <csv>
// [--notices | [--person-answers] [--override-blocking-sensors --user-input <choice>] [--override-keys <csv>]]:
// a Unit's checkpoint fires its stages' blocking gate checks on that Unit's own
// outputs before the person is asked to approve it (the checkpoint module runs
// it, since it cannot load this file), as a stage gate fires them before it
// opens: the same fireGateSensors and the same enforceBlockingGateSensors
// refusal, retried at the checkpoint's verify. A checkpoint no person answers
// (Construction autonomy) fires nothing: the late stage gate checks that Unit,
// where an unattended run halts, as it always has. An advisory check fires
// again only where its latest result on the Unit's files did not pass, so what
// the question says beside it is true now. With the checks off for the work
// fireGateSensors fires nothing and nothing is recorded. A pick of the
// person's that still stands is their answer: it is used, not asked again,
// for the findings they were shown when they made it; on a second pass (the
// verification command changed the files) it covers only the findings the
// first pass overrode. Prints the verification row's fields:
// the blocking checks that ran, how each ended and the files they read, by
// hash (the late stage gate leaves those out while they are unchanged), and an
// override's own fields as the gate records them; and the findings overridden.
function handleCheckpointChecks(args: string[]): void {
  const unit = getFlagValue(args, "--unit");
  const kind = getFlagValue(args, "--kind") ?? "unit";
  const stages = getFlagValue(args, "--stages");
  if (!unit || !stages) {
    error("Usage: aidlc-state.ts checkpoint-checks --unit <unit> --kind <unit|skeleton> --stages <csv> " +
      "[--notices | [--person-answers] [--override-blocking-sensors --user-input <choice>] [--override-keys <csv>]]");
  }
  const pd = resolveProjectDir(projectDir);
  const slugs = stages.split(",").map((part) => part.trim()).filter((part) => part !== "");
  const rel = (path: string): string => relative(pd, resolvePath(pd, path)).split(sep).join("/");
  // --notices: what the advisory checks still find on the Unit's outputs, read
  // from their latest results with nothing fired, in the words a gate says
  // them (failedCheckNotices); a blocking check is the refusal's, not a line.
  // Where the checkpoint runs no checks, it says nothing of them either.
  if (args.includes("--notices")) {
    const notices = !unitCheckpointChecksApply(readStateFile(pd)) ? [] : slugs.flatMap((slug) => {
      const stage = findStageBySlug(slug);
      if (stage?.for_each !== "unit-of-work") return [];
      const advisory = {
        ...stage,
        sensors_applicable: (stage.sensors_applicable ?? []).filter((sensor) => sensor.default_severity !== "blocking"),
      };
      // A checkpoint over several stages says which stage a line is about: their files share names.
      return failedCheckNotices(pd, advisory, unit).map((line) => slugs.length > 1 ? `${stage.name ?? slug}: ${line}` : line);
    });
    printLine(JSON.stringify({ notices }));
    return;
  }
  const fields: Record<string, string> = {};
  if (!args.includes("--person-answers")) {
    printLine(JSON.stringify({ fields, overridden: [] }));
    return;
  }
  const stateContent = readStateFile(pd);
  // Stage-major work (a skeleton checkpoint included) keeps its checks at the stage gate, which asks once.
  if (!unitCheckpointChecksApply(stateContent)) {
    printLine(JSON.stringify({ fields, overridden: [] }));
    return;
  }
  const keysFlag = getFlagValue(args, "--override-keys");
  const allowedKeys = keysFlag === undefined ? null : new Set(keysFlag.split(",").filter((key) => key !== ""));
  // What the person was last shown for each stage of this Unit (the refusal
  // before their pick): a pick of theirs covers those findings and no other.
  const shownFile = ".aidlc-engine/checkpoint-blocking-refusals.json";
  const root = recordDir(pd);
  let shown: Record<string, string[]> = {};
  try {
    shown = root === null ? {} : JSON.parse(readFileSync(join(root, shownFile), "utf-8")) as Record<string, string[]>;
  } catch {
    shown = {};
  }
  const recordShown = (slug: string, keys: string[]): void => {
    if (root === null) return;
    try {
      writeRecordFileNoFollow(root, shownFile, `${JSON.stringify({ ...shown, [`${unit}|${slug}`]: keys }, null, 2)}\n`);
    } catch {
      // Unrecorded, the next pick covers nothing it was not shown: the person is asked again.
    }
  };
  const overrideInput = args.includes("--override-blocking-sensors")
    ? getFlagValue(args, "--user-input")
    : BLOCKING_SENSOR_OVERRIDE_CHOICE;
  const ran: string[] = [];
  const checked: Record<string, string> = {};
  const overridden: BlockingSensorIssue[] = [];
  const overriddenKeys: string[] = [];
  for (const slug of slugs) {
    const stage = findStageBySlug(slug);
    if (stage?.for_each !== "unit-of-work") continue;
    const paths = declaredOutputsForGate(pd, stage, unit);
    if (paths.length === 0) continue;
    // A result row spells its output from the project folder as given; compared canonically.
    const latest = new Map<string, { kind: string }>();
    for (const result of latestSensorResults(readAuditShardEvents(pd), slug).values()) {
      try {
        latest.set(`${result.id}@${rel(realpathSync(resolveAuditProjectPath(pd, result.output)))}`, result);
      } catch {
        // A file no longer there has nothing to say.
      }
    }
    const gateChecks = (stage.sensors_applicable ?? []).filter((sensor) => sensor.fire_on === "gate");
    const blocking = gateChecks.filter((sensor) =>
      sensor.default_severity === "blocking" && paths.some((path) => gateSensorMatchesOutput(sensor, path))
    );
    const recheck = gateChecks.filter((sensor) =>
      sensor.default_severity !== "blocking" &&
      paths.some((path) => {
        const result = latest.get(`${sensor.id}@${rel(path)}`);
        return result !== undefined && result.kind !== "passed";
      })
    );
    if (blocking.length === 0 && recheck.length === 0) continue;
    const { issues, fingerprints } = fireGateSensors(pd, stage, stateContent, undefined, true, {
      sensorIds: new Set([...blocking, ...recheck].map((sensor) => sensor.id)),
      paths,
      unit,
    });
    if (blocking.length === 0) continue;
    const keyOf = (issue: BlockingSensorIssue): string => `${issue.sensorId}@${rel(issue.outputPath)}`;
    const seen = new Set(shown[`${unit}|${slug}`] ?? []);
    const standing = issues.length > 0 &&
      issues.every((issue) => seen.has(keyOf(issue))) &&
      (allowedKeys === null || issues.every((issue) => allowedKeys.has(keyOf(issue)))) &&
      hasBlockingSensorOverrideAuthorization(pd, slug, unit);
    if (issues.length > 0 && !standing) recordShown(slug, issues.map(keyOf));
    // A stage the person has not answered for is asked about, never refused for a pick they made elsewhere.
    const overrodeAt = issues.length > 0 && !standing
      ? overrodeAtEarlierUnits(pd, slug, unit, kind, [...new Set(issues.map((issue) => issue.sensorId))])
      : null;
    enforceBlockingGateSensors(
      pd, stateContent, slug,
      { kind: "checkpoint", unit, checkpointKind: kind, ...(overrodeAt === null ? {} : { overrodeAt }) },
      issues, standing, overrideInput,
    );
    const failed = new Set(issues.map((issue) => issue.sensorId));
    for (const sensor of blocking) {
      // A check fired when its files were held to their bytes (the checks off for the work fire nothing).
      if (!paths.some((path) => gateSensorMatchesOutput(sensor, path) && fingerprints.has(path))) continue;
      ran.push(`${slug}:${sensor.id}@${sensorEntryDigest(sensor)}=${failed.has(sensor.id) ? "overridden" : "passed"}`);
    }
    // Read as a commit reads it, so a file whose line endings a checkout changed is the same file.
    for (const path of fingerprints.keys()) checked[rel(path)] = committedTextSha256(readFileSync(path));
    overridden.push(...issues);
    overriddenKeys.push(...issues.map(keyOf));
  }
  if (ran.length > 0) {
    fields["Blocking Checks"] = ran.join(", ");
    fields["Checked Outputs"] = JSON.stringify(checked);
  }
  addBlockingSensorOverrideFields(fields, overridden, overridden.length > 0);
  printLine(JSON.stringify({ fields, overridden: overriddenKeys }));
}

// The stage gate the engine settles itself once every Unit of this walk is
// approved at its checkpoint (the late gate): no person approves it, so a
// team's blocking check refusing it is the agent's step to put to the person.
export function engineSettlesLateGate(
  pd: string,
  stateContent: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
): boolean {
  return stage.for_each === "unit-of-work" && unitCheckpointChecksApply(stateContent) &&
    !personAnswersGate(pd, stateContent, stage, null);
}

// Where a Unit's checkpoint runs its stages' blocking checks, and the late
// stage gate leaves out what those checkpoints checked: solo work built Unit by
// Unit with checkpoints. Anywhere else (stage-major work, its skeleton
// checkpoint included; team-owned Units) the stage gate checks every file.
function unitCheckpointChecksApply(stateContent: string): boolean {
  return !isTeamUnitOwnership(stateContent) && constructionCheckpointsApply(stateContent) &&
    getField(stateContent, "Construction Iteration") === "unit-major";
}

// What a blocking check's verdict at a checkpoint stood on besides the files:
// the check as the stage graph binds it (its severity, matches and when it
// fires); its script is not in it.
function sensorEntryDigest(sensor: { id: string; fire_on?: string; default_severity?: string; matches?: string }): string {
  return createHash("sha256")
    .update(JSON.stringify([sensor.id, sensor.fire_on ?? null, sensor.default_severity ?? null, sensor.matches ?? null]))
    .digest("hex")
    .slice(0, 12);
}

// The files each blocking check of a stage reads at the late stage gate in
// work built Unit by Unit with checkpoints: all of them, less each file a
// Unit's current approval was verified on with that check, while the file is
// as it was then (its hash on the verification row's Checked Outputs; under
// Guard Policy off or relaxed an approval stands over a later edit, so the
// file's own hash decides, not the approval). A Unit approved before its
// checkpoint ran checks, a Unit that skipped its code, a check added since
// or whose severity, match or timing changed, and a file edited since are
// checked here, once (a change to a check's script alone is not seen: the
// files it passed are not checked again); a check a Unit's checkpoint already
// ran on a file is not run on it again. Null: not such a gate, every check
// reads every file as it always has.
function lateGateChecks(pd: string, stage: GateStage, stateContent: string, artifacts?: string): Map<string, string[]> | null {
  if (stage.for_each !== "unit-of-work" || !unitCheckpointChecksApply(stateContent)) return null;
  const blocking = (stage.sensors_applicable ?? []).filter((sensor) =>
    sensor.fire_on === "gate" && sensor.default_severity === "blocking"
  );
  if (blocking.length === 0) return null;
  let evidence: ReturnType<typeof loadConstructionEvidence>;
  try {
    evidence = loadConstructionEvidence(pd, stateContent);
  } catch {
    return null;
  }
  const dag = evidence.dag;
  if (dag.state !== "ok" || dag.units.length === 0) return null;
  const all = dag.batches.flat();
  const paths = existingDeclaredArtifactPaths(pd, stage, artifacts);
  const rows = readAuditShardEvents(pd).filter((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED");
  const covered = new Set<string>();
  for (const unit of dag.units) {
    let checkpoint: ReturnType<typeof resolveConstructionCheckpoint>;
    try {
      checkpoint = resolveConstructionCheckpoint(pd, unit, constructionCheckpointKind(stateContent, unit, all), stateContent, evidence);
    } catch {
      continue;
    }
    const id = checkpoint.verification?.id;
    if (!checkpoint.approved || !checkpoint.stages.includes(stage.slug) || id === undefined) continue;
    const row = rows.find((candidate) =>
      auditBlockField(candidate.block, "Unit") === unit && auditBlockField(candidate.block, "Verification Id") === id
    );
    if (row === undefined) continue;
    const recorded = new Set((auditBlockField(row.block, "Blocking Checks") ?? "")
      .split(",").map((entry) => entry.trim().replace(/=.*$/, "")).filter((entry) => entry !== ""));
    let hashes: Record<string, string>;
    try {
      hashes = JSON.parse(auditBlockField(row.block, "Checked Outputs") ?? "{}") as Record<string, string>;
    } catch {
      continue;
    }
    for (const path of declaredOutputsForGate(pd, stage, unit)) {
      const rel = relative(pd, path).split(sep).join("/");
      let now: string;
      try {
        now = committedTextSha256(readFileSync(path));
      } catch {
        continue;
      }
      if (hashes[rel] === undefined || hashes[rel] !== now) continue;
      for (const sensor of blocking) {
        if (recorded.has(`${stage.slug}:${sensor.id}@${sensorEntryDigest(sensor)}`)) covered.add(`${sensor.id}\u0000${path}`);
      }
    }
  }
  return new Map(blocking.map((sensor) => [
    sensor.id,
    paths.filter((path) => !covered.has(`${sensor.id}\u0000${path}`)),
  ]));
}

// One gate evaluation from the late gate's fires, one per check.
function mergedGateEvaluation(parts: GateSensorEvaluation[]): GateSensorEvaluation {
  return {
    issues: parts.flatMap((part) => part.issues),
    fingerprints: new Map(parts.flatMap((part) => [...part.fingerprints])),
    failedFires: parts.flatMap((part) => part.failedFires),
  };
}

// completion-checks <slug> [--unit <unit>] --hand-off review|approval --again
// <command>: completionChecksStep for a tool that cannot load this one (the
// review request). Prints {"held":false} or {"held":true,"message":...}; a
// failure holds nothing, since the checks are advisory.
function handleCompletionChecks(args: string[]): void {
  const slug = args[0];
  const handOff = getFlagValue(args.slice(1), "--hand-off");
  const again = getFlagValue(args.slice(1), "--again");
  if (!slug || slug.startsWith("--") || (handOff !== "review" && handOff !== "approval") || !again) {
    error("Usage: aidlc-state.ts completion-checks <slug> [--unit <unit>] --hand-off review|approval --again <command>");
  }
  let message: string | null = null;
  try {
    message = completionChecksStep(resolveProjectDir(projectDir), slug, getFlagValue(args.slice(1), "--unit") ?? null, again, handOff);
  } catch {
    message = null;
  }
  printLine(JSON.stringify(message === null ? { held: false } : { held: true, message }));
}

// gate-start <slug> — fire gate-bound sensors, then open either the global
// stage gate or the claim-scoped team Unit gate.
// On an existing gate, re-run every opening guard without writing another
// transition. A consumed blocking-sensor override emits a Revalidated row so
// its human authorization cannot be reused; ordinary revalidation stays quiet.
// --recovered marks a BACKFILLED gate row (the engine opening a gate the
// conductor skipped, e.g. report's explicit-stage recovery) with
// Recovered=true so audit consumers can tell backfills from organic opens.
function handleGateStart(args: string[]): void {
  if (args.length < 1) {
    error(
      "Usage: aidlc-state.ts gate-start <slug> [--artifacts <csv>] " +
        "[--recovered [--person-approves]] [--override-blocking-sensors] [--user-input <choice>] " +
        "[--approves-together <csv>]",
    );
  }
  const slug = args[0];
  let artifacts: string | undefined;
  const artifactsIdx = args.indexOf("--artifacts");
  if (artifactsIdx !== -1 && artifactsIdx + 1 < args.length) {
    artifacts = args[artifactsIdx + 1];
  }
  const recovered = args.includes("--recovered");
  const overrideBlockingSensors = args.includes("--override-blocking-sensors");
  const overrideInput = getFlagValue(args.slice(1), "--user-input");

  const pd = resolveProjectDir(projectDir);
  // Sensor dispatch MUST stay outside the state transaction: aidlc-sensor.ts
  // takes the same audit lock around its FIRED and terminal rows.
  const preflightContent = readStateFile(pd);
  const preflightStage = findStageBySlug(slug);
  if (!preflightStage) error(`Unknown stage: ${slug}`);
  const preflightTeamGate = teamGateContext(
    preflightContent,
    preflightStage,
    args.slice(1),
  );
  if (!preflightTeamGate) {
    validateSlugInState(
      preflightContent,
      slug,
      ["in-progress", "awaiting-approval"],
    );
  }
  // A gate backfilled for the person's own approval (report approved with their
  // reply) opens for it over a review that never finished. It counts only when
  // the person replied since the last decision; the agent alone cannot use it.
  const personApproves =
    recovered &&
    args.includes("--person-approves") &&
    (preflightTeamGate !== null || !isAutonomousConstructionGate(preflightContent, preflightStage, pd)) &&
    (humanPresenceGuardDisabled() || humanRepliedSinceGate(pd));
  const personCall = (): PersonApproval | undefined =>
    personApproves ? { unfinishedReviews: [] } : undefined;
  admitStageAction(pd, preflightContent, preflightStage, {
    action: "present-approval-gate",
    ...(preflightTeamGate ? { unit: preflightTeamGate.unit } : {}),
    personCall: personCall(),
  });
  const personAnswers = personAnswersGate(pd, preflightContent, preflightStage, preflightTeamGate);
  // The gate the engine approves itself after every Unit's checkpoint: what a
  // checkpoint already checked is not checked, or asked about, again.
  const lateGate = personAnswers ? null : lateGateChecks(pd, preflightStage, preflightContent, artifacts);
  const gateSensorEvaluation = lateGate === null
    ? fireGateSensors(pd, preflightStage, preflightContent, artifacts, personAnswers)
    : mergedGateEvaluation([...lateGate].map(([id, paths]) =>
      fireGateSensors(pd, preflightStage, preflightContent, artifacts, false, { sensorIds: new Set([id]), paths, unit: null })
    ));
  enforceBlockingGateSensors(
    pd,
    preflightContent,
    slug,
    { kind: "gate", reportResult: "awaiting-approval" },
    gateSensorEvaluation.issues,
    overrideBlockingSensors,
    overrideInput,
  );

  // C2b lost-update safety: validate→transition→emit-audit→write under one
  // lock (the state-precondition check and the write see one snapshot).
  withAuditLock(pd, () => lookAgainInCall(() => {
  withdrawProtectedQuestions(pd, "*");
  let content = readStateFile(pd);

  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  const teamGate = teamGateContext(content, stage, args.slice(1));
  if (teamGate) {
    admitStageAction(pd, content, stage, {
      action: "present-approval-gate",
      unit: teamGate.unit,
      personCall: personCall(),
    });
    verifyGateSensorArtifactsUnchanged(slug, gateSensorEvaluation);
    const status = unitGateStatus(
      pd,
      stage.slug,
      teamGate.unit,
      teamGate.scope,
    );
    if (status === "approved") {
      error(
        `Gate for unit "${teamGate.unit}" of "${stage.slug}" is already approved.`,
      );
    }
    if (status === "awaiting-approval") {
      const questionId = openGateQuestionId(pd, slug, teamGate.unit);
      printLine(
        JSON.stringify({
          slug,
          unit: teamGate.unit,
          gate_scope: teamGate.scope,
          new_state: "awaiting-approval",
          already_awaiting_approval: true,
          revalidated: true,
          ...(questionId !== null ? { question_id: questionId } : {}),
        }),
      );
      return;
    }
    const timestamp = isoTimestamp();
    content = setField(content, "Last Updated", timestamp);
    const asked: Record<string, string> = {
      ...teamGateFields(stage, teamGate),
      ...(artifacts ? { Artifacts: artifacts } : {}),
      ...(recovered ? { Recovered: "true" } : {}),
      ...gateAskFields(pd, stage, content, teamGate.unit, []),
    };
    try {
      emitAudit(pd, "STAGE_AWAITING_APPROVAL", asked);
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    printLine(JSON.stringify({
      slug,
      unit: teamGate.unit,
      gate_scope: teamGate.scope,
      new_state: "awaiting-approval",
      timestamp,
      question_id: asked[QUESTION_ID_FIELD],
    }));
    return;
  }
  validateSlugInState(content, slug, ["in-progress", "awaiting-approval"]);
  const alreadyAwaiting = getSlugState(content, slug) === "awaiting-approval";
  admitStageAction(pd, content, stage, { action: "present-approval-gate", personCall: personCall() });
  verifyGateSensorArtifactsUnchanged(slug, gateSensorEvaluation);
  if (alreadyAwaiting) {
    let questionId: string | null = null;
    if (
      gateSensorEvaluation.issues.length > 0 &&
      overrideBlockingSensors
    ) {
      try {
        const fields: Record<string, string> = {
          Stage: slug,
          Revalidated: "true",
          ...gateAskFields(pd, stage, content, undefined, []),
        };
        addBlockingSensorOverrideFields(
          fields,
          gateSensorEvaluation.issues,
          true,
        );
        emitAudit(pd, "STAGE_AWAITING_APPROVAL", fields);
        questionId = fields[QUESTION_ID_FIELD];
      } catch (e) {
        error(`Audit emission failed: ${errorMessage(e)}`);
      }
    } else {
      questionId = openGateQuestionId(pd, slug, null);
    }
    printLine(
      JSON.stringify({
        slug,
        new_state: "awaiting-approval",
        already_awaiting_approval: true,
        revalidated: true,
        ...(questionId !== null ? { question_id: questionId } : {}),
      }),
    );
    return;
  }

  const together = approvesTogetherFlag(args.slice(1), content, slug);
  content = setCheckbox(content, slug, "awaiting-approval");
  const timestamp = isoTimestamp();
  content = setField(content, "Last Updated", timestamp);

  let questionId: string | undefined;
  try {
    const fields: Record<string, string> = {
      Stage: slug,
      ...approvesTogetherFields(together),
      ...gateAskFields(pd, stage, content, undefined, together),
      ...leadAgentFields(pd, content, stage),
    };
    if (artifacts) fields.Artifacts = artifacts;
    if (recovered) fields.Recovered = "true";
    addBlockingSensorOverrideFields(
      fields,
      gateSensorEvaluation.issues,
      overrideBlockingSensors,
    );
    emitAudit(pd, "STAGE_AWAITING_APPROVAL", fields);
    questionId = fields[QUESTION_ID_FIELD];
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  printLine(JSON.stringify({
    slug,
    new_state: "awaiting-approval",
    timestamp,
    ...(together.length > 0 ? { approves_together: together } : {}),
    ...(questionId !== undefined ? { question_id: questionId } : {}),
  }));
  }));
}

// The stages one late approval covers, as the engine named them in this gate's
// question. Only that exact list is recorded on the gate.
function approvesTogetherFlag(args: string[], content: string, slug: string): string[] {
  const raw = getFlagValue(args, "--approves-together");
  if (raw === undefined) return [];
  const listed = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const expected = approvesTogetherStages(content, slug);
  if (expected === null || listed.join(",") !== expected.join(",")) {
    error(
      `--approves-together for "${slug}" must name exactly the stages its gate covers ` +
        `(${expected?.join(", ") ?? "none"}).`,
    );
  }
  return listed;
}

// approve <slug> [--user-input <the choice as read>] [--message <id>]
//   [--fix-finding <review-artifact>#R-NN]... [--accept-finding <review-artifact>#R-NN]...
//   [--reject-finding <review-artifact>#R-NN=<human reason>]... [--reopen-finding <review-artifact>#R-NN=<human reason>]...
// Transition: [?] → [x] AND auto-advance to the next in-scope stage (or
// complete the workflow if this was the final stage). Human judgment ends
// at the gate response; everything after is deterministic bookkeeping, so
// approve owns it end-to-end. Emits GATE_APPROVED + STAGE_COMPLETED, then
// delegates to handleAdvance or handleCompleteWorkflow for the remaining
// transitions. Eliminates the t59-class bug where the orchestrator approved
// but forgot to call advance, leaving Current Stage pointing at a [x] slug.
function verifyApprovalDecision(
  pd: string,
  content: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
  userInput?: string,
  forceHuman = false,
  unit?: string,
  message?: string,
): { approvalInput: string | undefined; autonomousDecision: boolean; together: { first: string; row: AuditShardEvent } | null } {
  const autonomousDecision =
    !forceHuman && isAutonomousConstructionGate(content, stage, pd);
  // The choice the agent read from the person's reply, recorded as it passed
  // it: "Approve", "Accept as-is", "Add User Stories" alike. The engine reads
  // nothing into it.
  const approvalInput = userInput?.trim();
  // A later stage the person's one approval listed stands on that reply, until its
  // latest review since is not ready or leaves open a finding that reply never saw
  // (its gate's brief listed every covered stage's open findings).
  const together = autonomousDecision || forceHuman || humanPresenceGuardDisabled()
    ? null
    : approvedTogetherCover(pd, stage.slug, (review, opened) =>
      auditBlockField(review.block, "Verdict") !== "READY" || findingNeverShown(pd, stage, opened));
  if (!autonomousDecision && !humanPresenceGuardDisabled() && approvalInput && isNonAnswer(approvalInput)) {
    refuseForAgent(
      `Cannot approve "${stage.slug}" because the reply ${formatReceivedReply(approvalInput)} is ` +
        "cancellation boilerplate, not a decision. Re-present the original held gate with every offered " +
        "choice and wait for the human to choose one.",
    );
  }
  // Presence: a reply of the person's since the last decision and since the
  // stage started (the request that started the work is no answer to what the
  // stage made from it), and after the gate was first shown unless the agent
  // names the message it read their choice from (an approval given at the
  // learnings question just before the gate). Which question a reply answers
  // is the agent's to read.
  if (!autonomousDecision && !humanPresenceGuardDisabled() && together === null) {
    // A message the agent names is their reply since the last decision once it
    // is proved, whichever question was on screen when it came.
    if (message !== undefined) {
      const proof = proveMessage(pd, message, "approval");
      if ("refusal" in proof) refuseForAgent(proof.refusal);
      // Sent before the stage's output was last written, it did not see what
      // the gate shows, so it approves nothing there (the summary's rule);
      // gateShownToNamedReply says which writes count.
      const { step, named, before } = answeredBeforeShownStep(pd, stage.slug, {
        refused: `Cannot approve "${stage.slug}"`,
        question: `the "${stage.slug}" gate`,
        shown: "the gate",
        command: "report",
        why: "",
        shownWriting: gateShownToNamedReply(pd, stage.slug, proof.message.id, unit),
      }, proof.message);
      if (before) refuseForAgent(step, { personDecided: named });
    } else if (!humanRepliedSinceGate(pd)) {
      const why = "no new human reply has been received for this approval question.";
      const retry = openQuestionRetry(pd, stage.slug, why, gateOutputWriting(pd, stage.slug));
      if (retry !== null) refuseForAgent(retry, { personDecided: true });
      refuseForAgent(
        `Cannot approve "${stage.slug}" because ${why} Wait for the human to type their choice, then retry the ` +
          `approval.${commandTurnHint(pd)}${unattendedHumanPresenceHint(pd)}`,
      );
    }
    if (!repliedSinceStageStart(pd, stage.slug, message)) refuseForAgent(stageStartFloorRefusal("approve", stage.slug, message));
    const gate = { stage: stage.slug, ...(unit !== undefined ? { unit } : {}) };
    const shown = message === undefined ? personRepliedSinceGateShown(pd, gate) : undefined;
    if (shown === false) refuseGateShownAfterReply(pd, "approve", stage.slug, gate);
    // A stage gate the record never shows stands on this chat's reply, never
    // on another chat's answer to something else, and never on one sent before
    // what the gate shows was last written.
    if (shown === null && unit === undefined) {
      const shownWriting = gateOutputWriting(pd, stage.slug);
      if (!unshownGateReplyStands(pd, stage.slug, shownWriting)) refuseUnshownGate(pd, stage.slug, shownWriting);
    }
  }
  // The conductor reports the choice the person made; a report that names none
  // records nothing. They have replied by now (checked above), so the step is
  // to report the choice their reply makes, not to ask them again.
  if (!autonomousDecision && !humanPresenceGuardDisabled() && !userInput?.trim()) {
    refuseForAgent(
      `Cannot approve "${stage.slug}" because no choice was passed. The person has replied since the last ` +
        'decision: report the choice their reply makes with --user-input (for example "Approve"), or ask ' +
        "them if their reply is unclear.",
      { personDecided: true },
    );
  }
  return { approvalInput, autonomousDecision, together };
}

// A decision at a stage gate whose replies all came before the gate was shown:
// the agent names the reply that already answered it, or shows the gate. A
// command the person typed after the gate is said to be one.
function refuseGateShownAfterReply(
  pd: string,
  verb: "approve" | "request changes for",
  slug: string,
  gate: { stage: string; unit?: string },
): never {
  const { step, named } = answeredBeforeShownStep(pd, slug, {
    refused: `Cannot ${verb} "${slug}"`,
    question: `the "${slug}" gate`,
    shown: "the gate",
    command: "report",
    why: "no new human reply has been received for this approval question since it was shown.",
    ...(verb === "approve" ? { shownWriting: gateOutputWriting(pd, slug) } : {}),
  });
  const command = personCommandedSinceGateShown(pd, gate) === true ? ` ${COMMAND_TURN_SENTENCE}` : "";
  refuseForAgent(`${step}${command}`, { personDecided: named });
}

// What the gate showed the reply an approval names: its outputs as written
// before that reply, when it is the person's latest turn here and a reply of
// theirs came after the gate's latest showing (so this one did). What the
// agent writes after it, before their next message, does not move it, as their
// approval's own edits after it stand (inspectStageValidity). A review that
// finished after it and is not READY, or lists a finding as New or still open,
// goes to them at the gate (reviewVerdictStep): every write counts then, as at
// a team Unit's gate and when the record cannot be read.
function gateShownToNamedReply(pd: string, slug: string, message: string, unit?: string): ShownWriting | undefined {
  const shown = gateOutputWriting(pd, slug);
  if (shown === undefined || unit !== undefined) return shown;
  try {
    const { mine } = ownShardRows(pd);
    const at = mine.findLastIndex((row) => row.event === "HUMAN_TURN");
    const turn = mine[at];
    if (turn === undefined || auditBlockField(turn.block, "Message Id") !== message) return shown;
    if (personRepliedSincePresentation(pd, { stage: slug }) !== true) return shown;
    const review = mine.slice(at + 1)
      .findLast((row) => row.event === "REVIEW_COMPLETED" && auditBlockField(row.block, "Stage") === slug);
    if (review !== undefined && (auditBlockField(review.block, "Verdict") !== "READY" || reviewHasUnseenFinding(pd, slug))) {
      return shown;
    }
    return { ...shown, until: (row) => row.shard === turn.shard && row.pos === turn.pos };
  } catch {
    return shown;
  }
}

// An approval of a stage gate the record never shows, with no reply of theirs
// in this chat to stand on (since what the gate shows was last written, when
// the record says): the agent names the message that answered it, or shows the
// gate.
function refuseUnshownGate(pd: string, slug: string, shownWriting: ShownWriting | undefined): never {
  let written = false;
  try {
    written = shownWriting !== undefined && shownLastWrittenAt(pd, shownWriting) !== null;
  } catch {
    written = false;
  }
  const since = written ? `${shownWriting?.what} was last written` : "this stage last started";
  const { step, named } = answeredBeforeShownStep(pd, slug, {
    refused: `Cannot approve "${slug}"`,
    question: `the "${slug}" gate`,
    shown: "the gate",
    command: "report",
    why: `no reply of the person's in this chat since ${since} answers this gate.`,
    shownWriting,
  });
  refuseForAgent(step, { personDecided: named });
}

// A decision at a stage gate with no reply of theirs since the last decision
// but messages they sent while another engine question was on screen: the
// agent names the one that answered this gate, if one did. Ids and times only.
// With `shown` (an approval), one sent by the time the stage's output was last
// written is left out, as answeredBeforeShownStep leaves it out.
function openQuestionRetry(pd: string, slug: string, why: string, shown?: ShownWriting): string | null {
  let held: Array<{ id: string; at: string }> = [];
  try {
    const writtenAt = shown === undefined ? null : shownLastWrittenAt(pd, shown);
    held = personsGateReply(pd, resolveInvokingSessionId(pd), slug).elsewhere
      .filter((entry) => writtenAt === null || entry.at > writtenAt);
  } catch {
    held = [];
  }
  if (held.length === 0) return null;
  return messageRetryStep(held, { question: `the "${slug}" gate`, shown: "the gate", command: "report", why },
    ", sent while another question was on screen,");
}

// What the person's approval records for the open findings. A finding they
// named that it cannot take leaves their approval standing: only the agent's
// flag is wrong, so it goes back to the agent as their decision to record.
function approvalFindingsField(...args: Parameters<typeof approvalDispositionField>): string | undefined {
  try {
    return approvalDispositionField(...args);
  } catch (e) {
    if (e instanceof NamedFindingRefusal) refuseForAgent(e.approvalStep, { personDecided: true });
    throw e;
  }
}

function handleApprove(args: string[]): void {
  if (args.length < 1) {
    error(
      "Usage: aidlc-state.ts approve <slug> [--user-input <text>] [--message <id>] " +
        "[--fix-finding <review-artifact>#R-NN]... [--accept-finding <review-artifact>#R-NN]... " +
        "[--reject-finding <review-artifact>#R-NN=<human reason>]... [--reopen-finding <review-artifact>#R-NN=<human reason>]...",
    );
  }
  const slug = args[0];
  const { userInput, message, named } = parseApproveFlags(args.slice(1));

  const pd = resolveProjectDir(projectDir);
  const preflightContent = readStateFile(pd);
  const preflightStage = findStageBySlug(slug);
  if (!preflightStage) error(`Unknown stage: ${slug}`);
  const preflightTeamGate = teamGateContext(
    preflightContent,
    preflightStage,
    args.slice(1),
  );
  if (!preflightTeamGate) {
    validateSlugInState(preflightContent, slug, "awaiting-approval");
  }
  const preflightDecision = verifyApprovalDecision(
    pd,
    preflightContent,
    preflightStage,
    userInput,
    preflightTeamGate !== null,
    preflightTeamGate?.unit,
    message,
  );
  if (preflightTeamGate) {
    admitStageAction(pd, preflightContent, preflightStage, {
      action: "complete",
      entrypoint: "approve",
      unit: preflightTeamGate.unit,
      personCall: { unfinishedReviews: [] },
    });
  } else {
    verifyStageArtifacts(
      pd,
      preflightStage,
      "complete",
      !preflightDecision.autonomousDecision && !humanPresenceGuardDisabled(),
    );
    verifySummaryConfirmationPrecondition(
      pd,
      preflightContent,
      preflightStage,
    );
  }
  // Under Guard Policy relaxed or off an edit at the open gate is a change the
  // person's Approve accepts (the review scan names it once), never a Request
  // Changes they did not give.
  const preflightBackstop =
    preflightTeamGate === null &&
    !revisionBackstopDisabled() &&
    !preflightDecision.autonomousDecision &&
    !guardPolicyAcceptsChanges(pd, preflightContent) &&
    unrecordedRevisionSinceGateOpen(pd, preflightStage);
  const backstopSensorEvaluation = preflightBackstop
    ? fireGateSensors(pd, preflightStage, preflightContent)
    : { issues: [], fingerprints: new Map<string, string>(), failedFires: [] };

  // Per-stage token/cost rollup - computed BEFORE the lock opens (ledger read
  // only, try/caught). Approve is the STAGE_COMPLETED that fires in the normal
  // gate flow (the nested advance/complete-workflow suppress their own once this
  // one is audited), so the usage rollup attaches here. {} when no ledger exists.
  const usageFields = stageRollupFields(pd, slug);
  // C2b lost-update safety: the ENTIRE approve transaction — including the
  // nested handleAdvance / handleCompleteWorkflow calls below — runs under one
  // outer lock. withAuditLock is REENTRANT (per-pd depth counter): the nested
  // handlers' own withAuditLock calls bump depth 1→2→1 and run inline without
  // re-acquiring the OS lock, so approve+advance commit as one atomic unit and
  // no concurrent writer can interleave between approve's write and the
  // advance's re-read. The original ordering is preserved: approve writes its
  // own state (slug → [x]) BEFORE delegating, so the nested re-read sees it.
  withAuditLock(pd, () => lookAgainInCall(() => {
  let content = readStateFile(pd);

  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  const teamGate = teamGateContext(content, stage, args.slice(1));
  if (!teamGate) {
    validateSlugInState(content, slug, "awaiting-approval");
  }
  const { approvalInput, autonomousDecision, together } = verifyApprovalDecision(
    pd,
    content,
    stage,
    userInput,
    teamGate !== null,
    teamGate?.unit,
    message,
  );

  if (teamGate) {
    // A team Unit gate is always the person's to approve (checked above and below).
    const teamPersonCall: PersonApproval = { unfinishedReviews: [] };
    admitStageAction(pd, content, stage, {
      action: "complete",
      entrypoint: "approve",
      unit: teamGate.unit,
      personCall: teamPersonCall,
    });
    const reviewFindingDispositions = approvalFindingsField(
      pd,
      teamGate.stages,
      teamGate.unit,
      "person",
      named,
    );
    const status = unitGateStatus(
      pd,
      stage.slug,
      teamGate.unit,
      teamGate.scope,
    );
    if (status !== "awaiting-approval") {
      error(
        `Gate for unit "${teamGate.unit}" of "${stage.slug}" is ${status}; ` +
          "open or revise the gate before approving it.",
      );
    }
    if (
      !humanPresenceGuardDisabled() &&
      !humanRepliedSinceGate(pd)
    ) {
      refuseForAgent(
        `Refusing to approve unit "${teamGate.unit}" for "${slug}": a real human ` +
          `has not acted at this gate since it opened.${commandTurnHint(pd)}`,
      );
    }
    const timestamp = isoTimestamp();
    content = setField(content, "Last Updated", timestamp);
    try {
      emitAudit(pd, "GATE_APPROVED", {
        ...teamGateFields(stage, teamGate),
        ...(approvalInput ? { "User Input": approvalInput } : {}),
        ...personsWordsFields(pd, slug, message),
        ...briefDigestField(pd, stage, teamGate.unit),
        ...decisionsAcceptedOpenField(pd, slug, teamGate.unit),
        ...(stage.workspace_requires ? sourceWorkFields() : {}),
        ...(reviewFindingDispositions
          ? {
              [REVIEW_FINDING_DISPOSITIONS_FIELD]:
                reviewFindingDispositions,
            }
          : {}),
        ...(teamPersonCall.unfinishedReviews.length > 0 ? { Review: "not finished" } : {}),
        ...personGitNameField(pd),
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    sayChangedBeforeCodeGeneration(pd, slug);
    printLine(JSON.stringify({
      slug,
      unit: teamGate.unit,
      gate_scope: teamGate.scope,
      approved: true,
      timestamp,
      ...(teamPersonCall.unfinishedReviews.length > 0
        ? { change_notices: [unfinishedReviewsNotice(teamPersonCall.unfinishedReviews, teamGate.unit)] }
        : {}),
    }));
    return;
  }

  // Artifact guard (issue #366): a stage cannot be approved without evidence of
  // work on disk. Runs BEFORE any mutation so a refusal (error() -> exit) leaves
  // state untouched. The nested handleAdvance / handleCompleteWorkflow below see
  // the slug as already [x] and skip their own guard, so this is the single
  // enforcement point on the approve path. Bypass via AIDLC_SKIP_ARTIFACT_GUARD.
  // Covers per-unit Construction stages (globs the record's
  // construction/<unit>/<slug>/) and code-producing stages (workspace_requires).
  verifyStageArtifacts(pd, stage, "complete", !autonomousDecision && !humanPresenceGuardDisabled());
  verifySummaryConfirmationPrecondition(pd, content, stage);

  // The stages the open gate's one question named and that still wait: this
  // approval records them all, and report approves the rest in order.
  const listedTogether = ((): string[] => {
    if (together !== null || autonomousDecision) return [];
    const waiting = approvesTogetherStages(content, slug);
    const shown = openGateApprovesTogether(pd, slug);
    return waiting && shown[0] === slug ? shown.filter((s) => waiting.includes(s)) : [];
  })();

  // Gate-revision backstop: reconcile a revision the conductor performed at an
  // open gate but never recorded (it skipped the `reject` verb). When the ledger
  // proves the human revised this stage's artifact at the open gate with no
  // recorded reject (unrecordedRevisionSinceGateOpen; a write after the
  // person's approving turn carries out the approval and does not count),
  // backfill the missing GATE_REJECTED + STAGE_REVISING pair (tagged Recovered)
  // and persist [R].
  // A reviewer-bearing stage must then obtain a fresh post-rejection receipt
  // before this command may emit the recovered gate re-entry. When that guard
  // refuses, the durable [R] state routes the conductor through normal `revise`
  // after review instead of leaving an invalid [?] gate open.
  // Skipped under the off-switch and in autonomous Construction (no human at the
  // gate, so no human-driven revision to reconcile).
  const backstopNow =
    !revisionBackstopDisabled() &&
    !autonomousDecision &&
    !guardPolicyAcceptsChanges(pd, content) &&
    unrecordedRevisionSinceGateOpen(pd, stage);
  if (backstopNow && !preflightBackstop) {
    error(
      `Refusing to approve "${slug}": revision evidence changed during the gate ` +
        "preflight. Retry the approval so revised bytes can be checked before re-entry.",
    );
  }
  if (backstopNow) {
    const priorCount = getField(content, "Revision Count");
    const priorParsed = priorCount ? parseInt(priorCount, 10) : 0;
    const revCount = (Number.isFinite(priorParsed) ? priorParsed : 0) + 1;
    content = setField(content, "Revision Count", String(revCount));
    content = setCheckbox(content, slug, "revising");
    content = setField(content, "Last Updated", isoTimestamp());
    // Audit-first: a failed emission aborts before any state write (matches the
    // GATE_APPROVED/STAGE_COMPLETED try/catch below).
    try {
      emitAudit(pd, "GATE_REJECTED", {
        Stage: slug,
        Recovered: "true",
        Details:
          "Backfilled by the revision backstop: the artifact was revised at " +
          "an open gate with no reject recorded",
        ...priorAcceptedSourceFields(pd, stage),
      });
      emitAudit(pd, "STAGE_REVISING", {
        Stage: slug,
        "Revision count": String(revCount),
        Recovered: "true",
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    verifyGateSensorArtifactsUnchanged(slug, backstopSensorEvaluation);
    verifySummaryConfirmationPrecondition(pd, content, stage);
    verifyPipelineLinkPrecondition(pd, stage);
    if (!reviewerGateGuardDisabled()) {
      verifyReviewerPrecondition(pd, content, stage, "present-approval-gate");
    }
    enforceBlockingGateSensors(
      pd,
      content,
      slug,
      { kind: "gate", reportResult: "revised" },
      backstopSensorEvaluation.issues,
      false,
    );
    try {
      emitAudit(pd, "STAGE_AWAITING_APPROVAL", {
        Stage: slug,
        Recovered: "true",
        Details: "Re-entering gate after backfilled revision",
        ...gateAskFields(pd, stage, content, undefined, []),
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    content = setCheckbox(content, slug, "awaiting-approval");
    content = setField(content, "Last Updated", isoTimestamp());
    writeStateFile(pd, content);
  }

  // The shared admission chain for approve: artifacts and summary again (they
  // ran before the backstop above and are re-read here), then pipeline and
  // reviewer evidence. The router preflights `approve` through the same call.
  // The person's own approval goes over a review that never finished.
  const personCall: PersonApproval | undefined = autonomousDecision
    ? undefined
    : { unfinishedReviews: [] };
  admitStageAction(pd, content, stage, {
    action: "complete",
    entrypoint: "approve",
    personCall,
  });
  const reviewFindingDispositions = approvalFindingsField(
    pd,
    stage,
    undefined,
    autonomousDecision ? "nobody" : "person",
    named,
  );

  // Scope is required for next-stage derivation. Validate it before persisting
  // approval: a post-write routing failure would otherwise leave `[x]` as a
  // durable but incomplete approval and make crash recovery security-sensitive.
  const scope = getField(content, "Scope");
  if (!scope) {
    error(
      `State file has no Scope field. Refusing to advance after approve - fix the state file first.`,
    );
  }
  if (!validScopes().has(scope)) {
    error(
      `State file has invalid Scope "${scope}". Valid scopes: ${[...validScopes()].join(", ")}.`,
    );
  }

  const timestamp = isoTimestamp();

  content = setCheckbox(content, slug, "completed");
  content = setField(content, "Last Updated", timestamp);
  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));
  content = setField(content, "Last Completed Stage", slug);
  if (slug === "units-generation") content = unitPlanApproved(content, approvedUnitPlan(pd));

  // Capture before the first audit append. The lifecycle-facing helper is
  // fail-open: failures produce a receipt-less completion plus a persistent
  // warning instead of stranding GATE_APPROVED without STAGE_COMPLETED.
  const validationFields = stageValidationAuditFields(pd, stage, content);
  const validationWarning = validationFields[VALIDATION_WARNING_FIELD];

  // Atomic audit emissions (audit-first). GATE_APPROVED records the human
  // decision; STAGE_COMPLETED records the state transition the approval
  // implies. Both emit here so the audit trail is correct even if the
  // downstream advance/complete-workflow fails.
  try {
    const gateFields: Record<string, string> = { Stage: slug };
    if (approvalInput) gateFields["User Input"] = approvalInput;
    if (together) {
      // The person's one reply at the first listed stage approves this one too.
      Object.assign(gateFields, approvedTogetherWithField(together.first), approvedTogetherWordsFields(together.row));
    } else if (!autonomousDecision) {
      Object.assign(gateFields, personsWordsFields(pd, slug, message), approvesTogetherFields(listedTogether));
    }
    const theirs = together !== null || !autonomousDecision;
    if (reviewFindingDispositions) {
      gateFields[REVIEW_FINDING_DISPOSITIONS_FIELD] =
        reviewFindingDispositions;
    }
    if ((personCall?.unfinishedReviews.length ?? 0) > 0) gateFields.Review = "not finished";
    Object.assign(gateFields, briefDigestField(pd, stage, undefined), decisionsAcceptedOpenField(pd, slug, undefined));
    if (stage.workspace_requires) Object.assign(gateFields, sourceWorkFields());
    if (theirs) Object.assign(gateFields, personGitNameField(pd));
    Object.assign(gateFields, leadAgentFields(pd, content, stage));
    emitAudit(pd, "GATE_APPROVED", gateFields);

    emitAudit(pd, "STAGE_COMPLETED", {
      Stage: slug,
      ...validationFields,
      Details: `Stage ${stage.name} approved by gate`,
      ...usageFields,
    });
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  sayChangedBeforeCodeGeneration(pd, slug);
  if (personCall !== undefined && personCall.unfinishedReviews.length > 0) {
    printLine(JSON.stringify({ change_notices: [unfinishedReviewsNotice(personCall.unfinishedReviews)] }));
  }

  // No explicit consume step (ledger-event design): the GATE_APPROVED
  // emitted by this commit IS the freshness boundary for the next gate. A second
  // gate auto-cascaded in the same human turn finds the last gate resolution
  // (this GATE_APPROVED) AFTER the only HUMAN_TURN, so humanActedSinceGate refuses
  // it — one commit per human turn, from ledger order, with no marker to flip.
  const next = nextInScopeStage(slug, scope, content);
  if (next) {
    // Delegate to handleAdvance. The slug is now [x], so handleAdvance takes
    // the alreadyMarkedCompleted path and skips re-emitting STAGE_COMPLETED.
    // Reentrant call — runs under the depth-2 lock without re-acquire.
    handleAdvance([slug], validationWarning, personCall);
  } else if (buildWaitsForPush(content)) {
    // A Unit's build: its push finishes the work (aidlc-unit.ts push).
    printLine(JSON.stringify({ approved: slug, completed_count: completedCount, status: getField(content, "Status") ?? null }));
  } else {
    // Final stage — complete the workflow. handleCompleteWorkflow re-sets
    // the checkbox to [x] (idempotent) and emits PHASE_COMPLETED +
    // PHASE_VERIFIED + WORKFLOW_COMPLETED. Reentrant call — see above.
    handleCompleteWorkflow([slug], validationWarning, personCall);
  }
  }));
}

// The Unit plan as the person approved it; none written yet reads as no plan.
function approvedUnitPlan(pd: string): string {
  try {
    return readFileSync(unitDependencyPath(pd), "utf-8");
  } catch {
    return "";
  }
}

// The person's files the agent changed while this work was before Code
// Generation, said once with the way back on the step after this approval
// (aidlc-before-pick.ts).
function sayChangedBeforeCodeGeneration(pd: string, slug: string): void {
  try {
    sayWritesDuringWork(pd, slug, resolveInvokingSessionId(pd));
  } catch {
    // Unsaid: the approval stands.
  }
}

// Look up a flag's value while guarding against value-starting-with-"--"
// ambiguity. If the user forgets to provide a value (e.g. `--user-input
// --reason`), indexOf+slice would consume the next flag as the value —
// silently wrong. This helper errors cleanly when the value starts with "--".
// Returns undefined if the flag is absent.
function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  if (idx + 1 >= args.length) {
    error(`${flag} expects a value, got end of arguments.`);
  }
  const val = args[idx + 1];
  if (val.startsWith("--")) {
    error(`${flag} expects a value, got another flag: "${val}". Did you forget the value?`);
  }
  return val;
}

// Free-form rejection feedback can legitimately begin with "--". The
// orchestrator transports it as one unambiguous --feedback=<text> argv entry,
// while direct state callers may continue to use the separated form for
// ordinary values.
function getTextFlagValue(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline !== undefined) {
    if (args.includes(flag)) {
      error(`${flag} may be specified only once.`);
    }
    return inline.slice(prefix.length);
  }
  return getFlagValue(args, flag);
}

function getFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== flag) continue;
    if (i + 1 >= args.length) {
      error(`${flag} expects a value, got end of arguments.`);
    }
    const value = args[i + 1];
    if (value.startsWith("--")) {
      error(
        `${flag} expects a value, got another flag: "${value}". Did you forget the value?`,
      );
    }
    values.push(value);
    i++;
  }
  return values;
}

// Flag parser for approve: --user-input and --message (values), and the
// findings the person named as they approved, one flag per finding.
function parseApproveFlags(args: string[]): { userInput?: string; message?: string; named: NamedFindings } {
  return {
    userInput: getFlagValue(args, "--user-input"),
    message: getFlagValue(args, "--message"),
    named: {
      fix: getFlagValues(args, "--fix-finding"),
      accept: getFlagValues(args, "--accept-finding"),
      reject: getFlagValues(args, "--reject-finding"),
      reopen: getFlagValues(args, "--reopen-finding"),
    },
  };
}

// reject <slug> [--user-input <exact-choice>] [--feedback <text>] [--message <id>]
//   [--reject-finding <review-artifact>#R-NN=<human reason>]...
//   [--reopen-finding <review-artifact>#R-NN=<human reason>]...
// — transition
// [?] or [-] → [R], emit GATE_REJECTED + STAGE_REVISING, and increment Revision
// Count. The direct Active → Revising path deliberately does not fabricate a
// recovered approval gate: a persisted rejection is valid when gate-start was
// skipped, while STAGE_AWAITING_APPROVAL describes only a gate that passed its
// opening guards.
function handleReject(args: string[]): void {
  if (args.length < 1) {
    error(
      'Usage: aidlc-state.ts reject <slug> [--user-input "Request Changes"] ' +
        "[--feedback <text>] [--message <id>] " +
        "[--reject-finding <review-artifact>#R-NN=<human reason>]... " +
        "[--reopen-finding <review-artifact>#R-NN=<human reason>]...",
    );
  }
  const slug = args[0];
  let feedback =
    (getTextFlagValue(args.slice(1), "--feedback") ??
      getTextFlagValue(args.slice(1), "--reason"))?.trim();
  const rejectedFindings = getFlagValues(
    args.slice(1),
    "--reject-finding",
  );
  const reopenedFindings = getFlagValues(
    args.slice(1),
    "--reopen-finding",
  );
  const message = getFlagValue(args.slice(1), "--message");

  const pd = resolveProjectDir(projectDir);
  // C2b lost-update safety: validate→increment Revision Count→emit-audit→write
  // under one lock. The Revision Count read-modify-write is the exposed bit —
  // two concurrent rejects must not both read N and both write N+1 (one
  // increment lost). emit-then-write stays idempotent on retry: the lock
  // serialises, and re-running the same input recomputes from the locked
  // snapshot rather than double-incrementing a stale value.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  const teamGate = teamGateContext(content, stage, args.slice(1));
  if (!teamGate) {
    validateSlugInState(content, slug, ["awaiting-approval", "in-progress"]);
  }
  const feedbackStatus = guardRecoveryFeedbackStatus(pd, content, slug, teamGate?.unit);
  if (feedbackStatus === "other-remedy") {
    const selectedAction = selectedGuardRecoveryRemedyAction(
      pd,
      content,
      slug,
      teamGate?.unit,
    );
    // No remedy on the person's latest reply (none recorded yet, or a reply of
    // theirs came after one was): the agent records the one it read from it.
    refuseForAgent(
      selectedAction
        ? `Refusing to reject "${slug}": the recovery-question choice was not Request Changes. The selected action ` +
          `was "${selectedAction}". Carry it out, or re-present the recovery question and wait for the human to ` +
          "choose Request Changes."
        : `Refusing to reject "${slug}": no recovery choice is recorded on the person's latest reply yet. ` +
          "Record the one you read from it with " +
          `\`${aidlcToolInvocation("log")} answer --stage ${slug} --checkpoint guard-recovery ` +
          "--details 'Request Changes: <their words>'` (or the remedy they chose), then retry.",
      { personDecided: true },
    );
  }
  if (feedbackStatus === "awaiting-feedback") {
    refuseForAgent(
      `Refusing to reject "${slug}": what the person asked to change is not on the recovery record yet. ` +
        "When they have said it, record it with " +
        `\`${aidlcToolInvocation("log")} answer --stage ${slug} --checkpoint guard-recovery ` +
        "--details 'Request Changes: <their words>'` and retry; when they have not, ask \"What should change?\" " +
        "and end the turn.",
    );
  }
  const autonomousDecision =
    !teamGate &&
    getField(content, "Construction Checkpoints") !== "enabled" &&
    isAutonomousConstructionGate(content, stage, pd);
  // The person's own words. Their replies since the last decision and since
  // the stage started (or the one message the agent named), kept whole by the
  // human-turn hook, are the feedback, and the conductor's text is kept beside
  // them as the Conductor Summary: at a gate and after a guard-recovery Request
  // Changes alike. Autonomous Construction has no person at the gate. With no
  // recorded words the conductor's text is the feedback.
  const conductorFeedback = feedback;
  let personsWords: string | null = null;
  let personsMessage: string | null = null;
  let personsMessages: Record<string, string> = {};
  if (!autonomousDecision && (feedbackStatus === "not-applicable" || feedbackStatus === "ready")) {
    if (message !== undefined && !humanPresenceGuardDisabled()) {
      const proof = proveMessage(pd, message, "change request");
      if ("refusal" in proof) refuseForAgent(proof.refusal);
    }
    try {
      if (message !== undefined) {
        const named = readMessage(pd, message);
        const words = named?.words ? personsWordsText(named.words) : null;
        personsWords = words && !isNonAnswer(words) ? words : null;
        personsMessage = message;
      } else {
        const reply = personsGateReply(pd, resolveInvokingSessionId(pd), slug);
        personsWords = reply.words;
        personsMessage = reply.messageId;
        personsMessages = windowMessageIds(reply);
      }
    } catch {
      personsWords = null;
    }
  }
  // Beside their words the agent's text is its own, kept whole: nothing
  // compares the two.
  const conductorSummary = personsWords !== null && conductorFeedback ? conductorFeedback : undefined;
  if (personsWords !== null) feedback = personsWords;
  // At the gate, a question box's pick of Request Changes alone says nothing
  // about what to change: the rejection waits for their words
  // (changeWaitsForTheirWords), and the refusal below asks for them.
  const pickOnly = feedbackStatus === "not-applicable" && !autonomousDecision &&
    boxPickOfRequestChanges(pd, slug, message);
  // The agent's own flag, read again: from here on `feedback` holds the
  // person's words, and the reason beside the pick is the agent's alone.
  const agentReason = getTextFlagValue(args.slice(1), "--feedback") ?? getTextFlagValue(args.slice(1), "--reason");
  if (changeWaitsForTheirWords(pickOnly, agentReason)) feedback = undefined;
  if (!feedback) {
    refuseForAgent(
      `Refusing to reject "${slug}": Request Changes requires nonblank revision feedback in ` +
        `--feedback (or --reason through aidlc-orchestrate.ts report). ${ASK_WHAT_CHANGES}`,
      { asksWhatChanges: true },
    );
  }
  if (isNonAnswer(feedback)) {
    refuseForAgent(
      `Refusing to reject "${slug}": revision feedback ${formatReceivedReply(feedback)} is ` +
        "cancellation boilerplate. Re-present the original held gate with every offered choice " +
        "and wait for the human to choose one.",
    );
  }

  const autonomousMode = isAutonomousMode(content);
  const recoveryResetNeedsHuman =
    !teamGate &&
    autonomousMode &&
    reviewRecoverySpentInCurrentAttempt(pd, content, stage);
  // A change request stands on a reply of the person's since the last decision
  // and since the stage started, as an approval does: the request that started
  // the work asked for no change to what the stage made. A guard-recovery
  // choice binds its own reply above.
  const sinceStageStart = feedbackStatus !== "not-applicable" || repliedSinceStageStart(pd, slug, message);
  // A message the agent named (proved above) is their reply since the last
  // decision, whichever question was on screen when it came.
  const repliedHere = (message !== undefined && feedbackStatus === "not-applicable" && !autonomousDecision) ||
    humanRepliedSinceGate(pd);
  if (
    !autonomousDecision && !humanPresenceGuardDisabled() && repliedHere && !sinceStageStart
  ) {
    refuseForAgent(stageStartFloorRefusal("request changes for", slug, message));
  }
  // Once the gate is shown, a change request stands on a reply after it, unless
  // the agent names the message it read the request from. A stage still
  // running ("that's wrong, redo it" mid-stage) and a guard-recovery choice
  // (it binds its own reply above) need only the checks around this one.
  const gate = { stage: slug, ...(teamGate ? { unit: teamGate.unit } : {}) };
  if (
    !autonomousDecision && !humanPresenceGuardDisabled() && repliedHere &&
    feedbackStatus === "not-applicable" && message === undefined &&
    personRepliedSinceGateShown(pd, gate) === false
  ) {
    refuseGateShownAfterReply(pd, "request changes for", slug, gate);
  }
  if (
    (!autonomousDecision || recoveryResetNeedsHuman) &&
    !humanPresenceGuardDisabled() &&
    !repliedHere
  ) {
    if (recoveryResetNeedsHuman) {
      refuseForAgent(
        `Cannot request changes for "${slug}" because its recovery review has already ` +
          `been used and only a new human choice can start another review attempt. Present ` +
          `the situation at the approval question and wait for a typed Request Changes choice.${unattendedHumanPresenceHint(pd)}`,
      );
    }
    const why = "no new human reply has been received for this approval question.";
    const retry = feedbackStatus === "not-applicable" ? openQuestionRetry(pd, slug, why) : null;
    if (retry !== null) refuseForAgent(retry, { personDecided: true });
    refuseForAgent(
      `Cannot request changes for "${slug}" because ${why} Wait for the human to type Request Changes and their ` +
        `feedback, then retry.${commandTurnHint(pd)}${unattendedHumanPresenceHint(pd)}`,
    );
  }

  let reviewFindingDispositions: string | undefined;
  try {
    reviewFindingDispositions = rejectedFindingDispositionField(
      pd,
      teamGate?.stages ?? stage,
      rejectedFindings,
      teamGate?.unit,
      reopenedFindings,
    );
  } catch (e) {
    if (e instanceof LaterStageFindingRejection) refuseForAgent(e.message);
    throw e;
  }

  if (teamGate) {
    const priorStatus = unitGateStatus(
      pd,
      stage.slug,
      teamGate.unit,
      teamGate.scope,
    );
    if (
      priorStatus !== "awaiting-approval" &&
      priorStatus !== "pending"
    ) {
      error(
        `Gate for unit "${teamGate.unit}" of "${stage.slug}" is ${priorStatus}; ` +
          "only a pending or awaiting gate can be rejected.",
      );
    }
    const current = getField(content, "Revision Count");
    const parsed = current ? parseInt(current, 10) : 0;
    const revCount = (Number.isFinite(parsed) ? parsed : 0) + 1;
    content = setField(content, "Revision Count", String(revCount));
    const timestamp = isoTimestamp();
    content = setField(content, "Last Updated", timestamp);
    const fields = teamGateFields(stage, teamGate);
    try {
      emitAudit(pd, "GATE_REJECTED", {
        ...fields,
        Feedback: feedback,
        ...(conductorSummary ? { [CONDUCTOR_SUMMARY_FIELD]: conductorSummary } : {}),
        ...(personsMessage ? { [PERSONS_MESSAGE_FIELD]: personsMessage } : {}),
        ...personsMessages,
        ...(reviewFindingDispositions
          ? {
              [REVIEW_FINDING_DISPOSITIONS_FIELD]:
                reviewFindingDispositions,
            }
          : {}),
        ...personGitNameField(pd),
      });
      emitAudit(pd, "STAGE_REVISING", {
        ...fields,
        "Revision count": String(revCount),
        Feedback: feedback,
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    printLine(JSON.stringify({
      slug,
      unit: teamGate.unit,
      gate_scope: teamGate.scope,
      new_state: "revising",
      revision_count: revCount,
      timestamp,
      ...personsFeedbackOutput(pickOnly ? null : personsWords),
    }));
    return;
  }

  // Increment Revision Count. Guard against non-numeric values (missing field,
  // manual edits, legacy state files) by coercing non-integers to 0.
  const current = getField(content, "Revision Count");
  const parsed = current ? parseInt(current, 10) : 0;
  const revCount = (Number.isFinite(parsed) ? parsed : 0) + 1;
  content = setField(content, "Revision Count", String(revCount));

  content = setCheckbox(content, slug, "revising");
  const timestamp = isoTimestamp();
  content = setField(content, "Last Updated", timestamp);

  try {
    const rejFields: Record<string, string> = {
      Stage: slug,
      Feedback: feedback,
      ...(conductorSummary ? { [CONDUCTOR_SUMMARY_FIELD]: conductorSummary } : {}),
      ...(personsMessage ? { [PERSONS_MESSAGE_FIELD]: personsMessage } : {}),
      ...personsMessages,
      ...priorAcceptedSourceFields(pd, stage),
    };
    if (reviewFindingDispositions) {
      rejFields[REVIEW_FINDING_DISPOSITIONS_FIELD] =
        reviewFindingDispositions;
    }
    if (!autonomousDecision) Object.assign(rejFields, personGitNameField(pd));
    emitAudit(pd, "GATE_REJECTED", rejFields);
    emitAudit(pd, "STAGE_REVISING", {
      Stage: slug,
      "Revision count": String(revCount),
      Feedback: feedback,
    });
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  printLine(JSON.stringify({
    slug,
    new_state: "revising",
    revision_count: revCount,
    timestamp,
    ...personsFeedbackOutput(pickOnly ? null : personsWords),
  }));
  });
}

// Whether the one reply of the person's since the gate on this stage (or the
// message the agent names) is a question box's pick of the Request Changes
// choice: the box's own reply row, its reply one of the choices that box
// offered. Host structure, never a typed reply: a reply typed in the chat, or
// words typed into the box that are not one of its choices, is their reply,
// and the agent's to read.
export function boxPickOfRequestChanges(projectDir: string, stage: string, message?: string): boolean {
  try {
    const ids = message !== undefined
      ? [message]
      : personsGateReply(projectDir, resolveInvokingSessionId(projectDir), stage).replies.map((reply) => reply.id);
    if (ids.length !== 1) return false;
    const { mine } = ownShardRows(projectDir);
    const turn = mine.findLastIndex((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Message Id") === ids[0]);
    const picks: string[] = [];
    for (let index = turn + 1; turn !== -1 && index < mine.length && mine[index].event !== "HUMAN_TURN"; index++) {
      if (mine[index].event !== "QUESTION_REPLIED") continue;
      const options = JSON.parse(auditBlockField(mine[index].block, "Options") ?? "[]") as string[];
      const picked = options.indexOf(auditBlockField(mine[index].block, "Reply") ?? "");
      picks.push(picked === -1 ? "" : stripRecommendedDecorator(options[picked]));
    }
    return picks.length === 1 && picks[0] === APPROVAL_GATE_CHOICES[1];
  } catch {
    return false;
  }
}

// reject's JSON says when the feedback is the person's recorded words, so
// `report` can say they need no rewording; the words stay on the record, never
// in an engine print.
function personsFeedbackOutput(personsWords: string | null): Record<string, string> {
  return personsWords === null ? {} : { feedback_source: "person" };
}

// revise <slug> — fire gate-bound sensors, then transition [R] → [?]
// (re-enter gate after revision work)
function handleRevise(args: string[]): void {
  if (args.length < 1) {
    error(
      "Usage: aidlc-state.ts revise <slug> [--override-blocking-sensors] " +
        "[--user-input <choice>] [--approves-together <csv>]",
    );
  }
  const slug = args[0];
  const overrideBlockingSensors = args.includes("--override-blocking-sensors");
  const overrideInput = getFlagValue(args.slice(1), "--user-input");

  const pd = resolveProjectDir(projectDir);
  // Sensor dispatch MUST stay outside the state transaction: aidlc-sensor.ts
  // takes the same audit lock around its FIRED and terminal rows.
  const preflightContent = readStateFile(pd);
  const preflightStage = findStageBySlug(slug);
  if (!preflightStage) error(`Unknown stage: ${slug}`);
  const preflightTeamGate = teamGateContext(
    preflightContent,
    preflightStage,
    args.slice(1),
  );
  if (preflightTeamGate) {
    const status = unitGateStatus(
      pd,
      preflightStage.slug,
      preflightTeamGate.unit,
      preflightTeamGate.scope,
    );
    if (status !== "revising") {
      error(
        `Gate for unit "${preflightTeamGate.unit}" of "${preflightStage.slug}" is ${status}; ` +
          "only a revising gate can re-enter approval.",
      );
    }
  } else {
    validateSlugInState(preflightContent, slug, "revising");
  }
  admitStageAction(pd, preflightContent, preflightStage, {
    action: "revise",
    ...(preflightTeamGate ? { unit: preflightTeamGate.unit } : {}),
  });
  const gateSensorEvaluation = fireGateSensors(
    pd,
    preflightStage,
    preflightContent,
    undefined,
    personAnswersGate(pd, preflightContent, preflightStage, preflightTeamGate),
  );
  enforceBlockingGateSensors(
    pd,
    preflightContent,
    slug,
    { kind: "gate", reportResult: "revised" },
    gateSensorEvaluation.issues,
    overrideBlockingSensors,
    overrideInput,
  );

  // C2b lost-update safety: validate→transition→emit-audit→write under one lock.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  const teamGate = teamGateContext(content, stage, args.slice(1));
  if (teamGate) {
    const status = unitGateStatus(
      pd,
      stage.slug,
      teamGate.unit,
      teamGate.scope,
    );
    if (status !== "revising") {
      error(
        `Gate for unit "${teamGate.unit}" of "${stage.slug}" is ${status}; ` +
          "only a revising gate can re-enter approval.",
      );
    }
    admitStageAction(pd, content, stage, {
      action: "revise",
      unit: teamGate.unit,
    });
    const timestamp = isoTimestamp();
    content = setField(content, "Last Updated", timestamp);
    try {
      emitAudit(pd, "STAGE_AWAITING_APPROVAL", {
        ...teamGateFields(stage, teamGate),
        Details: "Re-entering unit gate after revision",
        ...gateAskFields(pd, stage, content, teamGate.unit, []),
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, content);
    printLine(JSON.stringify({
      slug,
      unit: teamGate.unit,
      gate_scope: teamGate.scope,
      new_state: "awaiting-approval",
      timestamp,
    }));
    return;
  }
  validateSlugInState(content, slug, "revising");
  const keptReview: KeptReview = {};
  admitStageAction(pd, content, stage, { action: "revise", keptReview });
  verifyGateSensorArtifactsUnchanged(slug, gateSensorEvaluation);

  const together = approvesTogetherFlag(args.slice(1), content, slug);
  content = setCheckbox(content, slug, "awaiting-approval");
  const timestamp = isoTimestamp();
  content = setField(content, "Last Updated", timestamp);

  try {
    const fields: Record<string, string> = {
      Stage: slug,
      Details: "Re-entering gate after revision",
      ...(keptReview.rejection ? { [REVIEW_KEPT_FIELD]: keptReview.rejection.timestamp } : {}),
      ...approvesTogetherFields(together),
      ...gateAskFields(pd, stage, content, undefined, together),
      ...leadAgentFields(pd, content, stage),
    };
    addBlockingSensorOverrideFields(
      fields,
      gateSensorEvaluation.issues,
      overrideBlockingSensors,
    );
    emitAudit(pd, "STAGE_AWAITING_APPROVAL", fields);
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  printLine(JSON.stringify({
    slug,
    new_state: "awaiting-approval",
    timestamp,
    ...(together.length > 0 ? { approves_together: together } : {}),
  }));
  });
}

// skip <slug> [--reason <text>] [--route | --unit <name>]
//
// The historical un-routed form remains a narrow state primitive for internal
// repair and tests: it flips [ ]/[-]/[R] to [S] and emits STAGE_SKIPPED.
// `--route` is the engine-owned stage outcome. In one locked transaction it
// preserves [S], emits STAGE_SKIPPED exactly once, then starts the next
// in-scope stage (including phase-boundary events) or completes the workflow.
// An [S] slug with an unmoved Current Stage is accepted only on this internal
// routed path so an interrupted historical transition can finish without
// duplicating STAGE_SKIPPED.
//
// `--unit <name>` is the engine-owned skip of one (stage, Unit) beat of the
// unit-major walk; the orchestrator has already matched the live beat. It emits
// a UNIT_SKIPPED receipt at the Unit's current Run floor (the same floor as
// UNIT_COMPLETED), so that Unit owes the stage nothing in this attempt while
// every other Unit still does. Only when no Unit owes the stage any more (each
// is skipped or kind-vacuous) does the stage itself become [S]: a later block
// stage is marked in place with one conditional STAGE_SKIPPED, and the Current
// Stage takes the routed path above. A team-owned Unit's skip writes only its
// receipt, which travels with the Unit's published work.
function handleSkip(args: string[]): void {
  if (args.length < 1) {
    error("Usage: aidlc-state.ts skip <slug> [--reason <text>] [--route | --unit <name>]");
  }
  const slug = args[0];
  let reason = getFlagValue(args.slice(1), "--reason")?.trim();
  let route = args.includes("--route");
  const unit = getFlagValue(args.slice(1), "--unit")?.trim();
  if (route && unit !== undefined) {
    error("aidlc-state.ts skip takes --route or --unit, not both.");
  }

  const pd = resolveProjectDir(projectDir);
  const workflowUsageFields = workflowRollupFields(pd);
  // C2b lost-update safety: validate→transition→emit-audit→write under one lock.
  withAuditLock(pd, () => {
  let content = readStateFile(pd);

  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);
  if (unit !== undefined) {
    if (!reason) {
      error("aidlc-state.ts skip --unit requires a nonblank --reason <text>.");
    }
    const unitNameError = validateUnitName(unit);
    if (unitNameError) error(unitNameError);
    const currentStage = getField(content, "Current Stage") ?? "";
    const graph = loadStageGraph();
    const currentIndex = graph.findIndex((s) => s.slug === currentStage);
    // A Unit's step reopened behind its stage approval (#1411): the stage
    // stays approved for every other Unit, so only this Unit's skip is
    // recorded and the checkbox and Current Stage are left as they are.
    const approvedBehind = currentIndex > graph.findIndex((s) => s.slug === slug) &&
      getSlugState(content, slug) === "completed";
    if (!approvedBehind) validateSlugInState(content, slug, ["pending", "in-progress", "revising"]);
    const perUnitConstruction = (s: { phase: string; for_each?: string } | undefined) =>
      s?.phase === "construction" && s.for_each === "unit-of-work";
    const teamOwned = isTeamUnitOwnership(content);
    if (
      getField(content, "Construction Iteration")?.trim() !== "unit-major" ||
      !perUnitConstruction(stage) ||
      !perUnitConstruction(graph[currentIndex]) ||
      (!approvedBehind && currentIndex > graph.findIndex((s) => s.slug === slug))
    ) {
      error(
        `Cannot skip "${slug}" for unit "${unit}": a one-unit skip needs Construction Iteration: ` +
          `unit-major, and a per-unit Construction stage at or after Current Stage "${currentStage}", ` +
          "or one approved before it.",
      );
    }
    const dag = resolveBoltDag(pd);
    if (dag.state !== "ok" || !dag.units.includes(unit)) {
      error(`Cannot skip "${slug}" for unit "${unit}": it is not in the authoritative unit DAG.`);
    }
    const owes = (name: string): boolean =>
      filterProducesByKind(
        stage.produces_kinds,
        stage.produces ?? [],
        dag.unitKinds?.get(name) ?? null,
      ).length > 0;
    if (!owes(unit)) {
      error(`Cannot skip "${slug}" for unit "${unit}": that unit owes nothing for this stage.`);
    }
    // Floored per Unit wherever its other lifecycle rows are, as the Unit's
    // UNIT_STARTED and UNIT_COMPLETED rows are.
    const checkpoints = unitScopedLifecycleFloors(content);
    try {
      const name = isPersonAskedSkipReason(reason) ? personGitNameField(pd) : {};
      emitAudit(pd, "UNIT_SKIPPED", unitSkippedFields(pd, slug, unit, reason, checkpoints, claimAttemptFields(pd, unit), name));
      // The Unit's review of that code has nothing to read: it is skipped with
      // it. Its own row, because the Unit walk reads each step's rows, not the
      // derived skip unitSkippedUnits gives.
      const review = reviewStageOf(slug);
      if (review !== null && effectivePlanAction(review, getField(content, "Scope")?.trim() ?? "", content) === "EXECUTE") {
        emitAudit(pd, "UNIT_SKIPPED", unitSkippedFields(pd, review, unit, reason, checkpoints, claimAttemptFields(pd, unit), name));
      }
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    // A Unit's step the person asked to skip spends what they typed for it:
    // their words were the skip. The agent's own skip leaves them kept.
    if (isPersonAskedSkipReason(reason)) clearGateWords(pd);
    // A team's Unit is skipped for itself only: the stage's own checkbox is
    // derived from every team's Units, so it is never marked or routed here.
    if (teamOwned) {
      printLine(JSON.stringify({ slug, unit, new_state: "unit-skipped" }));
      return;
    }
    if (approvedBehind) {
      printLine(JSON.stringify({ slug, unit, new_state: "unit-skipped", stage_state: "completed" }));
      return;
    }
    const skipped = unitSkippedUnits(pd, slug, undefined, content);
    const stillOwed = dag.units.filter((name) => owes(name) && !skipped.has(name));
    if (stillOwed.length > 0) {
      printLine(JSON.stringify({ slug, unit, new_state: "unit-skipped", owed_by: stillOwed }));
      return;
    }
    // No Unit owes the stage now: the stage itself is skipped.
    reason = `No unit needs this stage; the last, "${unit}", was skipped: ${reason}`;
    if (slug === currentStage) {
      route = true;
    } else {
      const scope = getField(content, "Scope") ?? "";
      content = setCheckbox(content, slug, "skipped");
      const nextStage = nextInScopeStage(currentStage, scope, content);
      content = setField(content, "Next Stage", nextStage ? nextStage.slug : "none");
      const timestamp = isoTimestamp();
      content = setField(content, "Last Updated", timestamp);
      try {
        emitAudit(pd, "STAGE_SKIPPED", {
          Stage: slug,
          Reason: reason,
          "Skip Kind": "conditional-runtime",
        });
      } catch (e) {
        error(`Audit emission failed: ${errorMessage(e)}`);
      }
      writeStateFile(pd, content);
      printLine(JSON.stringify({ slug, unit, new_state: "skipped", timestamp }));
      return;
    }
  }
  if (!route) {
    validateSlugInState(content, slug, ["pending", "in-progress", "revising"]);

    content = setCheckbox(content, slug, "skipped");
    const timestamp = isoTimestamp();
    content = setField(content, "Last Updated", timestamp);

    try {
      const fields: Record<string, string> = { Stage: slug };
      if (reason) fields.Reason = reason;
      if (isPersonAskedSkipReason(reason)) Object.assign(fields, personGitNameField(pd));
      emitAudit(pd, "STAGE_SKIPPED", fields);
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }

    writeStateFile(pd, content);
    printLine(JSON.stringify({ slug, new_state: "skipped", timestamp }));
    return;
  }

  if (!reason) {
    error("aidlc-state.ts skip --route requires a nonblank --reason <text>.");
  }
  // A stage waiting at its approval gate may be skipped only once its plan
  // row says SKIP (the person decided it no longer applies: they said the
  // work is a new project) or the person asked to skip it, so the gate
  // closes as skipped, not approved.
  const personDecided = parseStateStageSuffixes(content).get(slug) === "SKIP" ||
    isPersonAskedSkipReason(reason);
  validateSlugInState(content, slug, [
    "in-progress",
    "revising",
    "skipped",
    ...(personDecided ? ["awaiting-approval" as const] : []),
  ]);
  const currentStage = getField(content, "Current Stage");
  if (currentStage !== slug) {
    error(
      `Cannot route skipped stage "${slug}": Current Stage is "${currentStage ?? ""}".`,
    );
  }
  const scope = getField(content, "Scope");
  if (!scope) {
    error(
      "State file has no Scope field. Refusing to route skip - fix the state file first.",
    );
  }
  if (!validScopes().has(scope)) {
    error(
      `State file has invalid Scope "${scope}". Valid scopes: ${[...validScopes()].join(", ")}.`,
    );
  }

  const wasSkipped = getSlugState(content, slug) === "skipped";
  const skipAuditTail = wasSkipped
    ? currentRoutedSkipAuditTail(pd, slug)
    : null;
  const skipAlreadyAudited = skipAuditTail !== null;
  content = setCheckbox(content, slug, "skipped");
  const timestamp = isoTimestamp();
  const nextStage = nextInScopeStage(slug, scope, content);
  const crossesPhaseBoundary =
    nextStage !== null && stage.phase !== nextStage.phase;
  const boundaryTarget = nextStage?.phase ?? "(end)";
  const boundary = `${stage.phase} → ${nextStage?.phase ?? "end"}`;
  const phaseCompletedAlreadyAudited = skipAuditTail !== null && auditTailHasFields(
    skipAuditTail,
    "PHASE_COMPLETED",
    {
      "From phase": stage.phase,
      "To phase": boundaryTarget,
    },
  );
  const phaseVerifiedAlreadyAudited = skipAuditTail !== null && auditTailHasFields(
    skipAuditTail,
    "PHASE_VERIFIED",
    { "Phase boundary": boundary },
  );
  const phaseStartedAlreadyAudited = nextStage
    ? skipAuditTail !== null && auditTailHasFields(skipAuditTail, "PHASE_STARTED", {
        Phase: nextStage.phase,
        Scope: scope,
      })
    : false;
  const stageStartedAlreadyAudited = nextStage
    ? skipAuditTail !== null && auditTailHasFields(skipAuditTail, "STAGE_STARTED", {
        Stage: nextStage.slug,
      })
    : false;
  const workflowCompletedAlreadyAudited = nextStage === null
    ? skipAuditTail !== null && auditTailHasFields(skipAuditTail, "WORKFLOW_COMPLETED", {
        Scope: scope,
        Details: `Scope: ${scope}, final stage ${slug} skipped`,
      })
    : false;

  if (nextStage) {
    content = setCheckbox(withStageProgressRow(content, nextStage.slug), nextStage.slug, "in-progress");
    const nextAfterNext = nextInScopeStage(nextStage.slug, scope, content);
    content = setField(content, "Current Stage", nextStage.slug);
    content = setField(content, "Lifecycle Phase", nextStage.phase.toUpperCase());
    content = setField(
      content,
      "Next Stage",
      nextAfterNext ? nextAfterNext.slug : "none",
    );
    content = setField(content, "In Progress", nextStage.slug);
    content = setField(content, "Active Agent", nextStage.lead_agent);
    content = setField(content, "Status", "Running");
    content = setField(content, "Next Action", `Execute ${nextStage.name}`);
    if (crossesPhaseBoundary) {
      content = setPhaseProgress(content, stage.phase, "Verified");
      content = setPhaseProgress(content, nextStage.phase, "Active");
    }
  } else {
    content = setField(content, "Status", "Completed");
    content = setField(content, "In Progress", "none");
    content = setField(content, "Next Stage", "none");
    content = setField(content, "Next Action", "Workflow complete");
    content = setPhaseProgress(content, stage.phase, "Verified");
  }
  content = setField(
    content,
    "Completed",
    String(countCheckboxes(content, "completed")),
  );
  content = setField(content, "Last Updated", timestamp);

  try {
    if (!skipAlreadyAudited) {
      emitAudit(pd, "STAGE_SKIPPED", {
        Stage: slug,
        Reason: reason,
        "Skip Kind": "conditional-runtime",
        ...(isPersonAskedSkipReason(reason) ? personGitNameField(pd) : {}),
      });
    }
    if (nextStage) {
      if (crossesPhaseBoundary) {
        if (!phaseCompletedAlreadyAudited) {
          emitAudit(pd, "PHASE_COMPLETED", {
            "From phase": stage.phase,
            "To phase": nextStage.phase,
            "Stages completed": String(countCheckboxes(content, "completed")),
          });
        }
        if (!phaseVerifiedAlreadyAudited) {
          emitAudit(pd, "PHASE_VERIFIED", {
            "Phase boundary": boundary,
          });
        }
        if (!phaseStartedAlreadyAudited) {
          emitAudit(pd, "PHASE_STARTED", {
            Phase: nextStage.phase,
            Scope: scope,
          });
        }
      }
      if (!stageStartedAlreadyAudited) {
        emitAudit(pd, "STAGE_STARTED", {
          Stage: nextStage.slug,
          Agent: nextStage.lead_agent,
          ...answerModeStageStartedFields(pd),
          ...(nextStage.workspace_requires
            ? sourceBaselineAuditFields(pd, nextStage.slug)
            : {}),
        });
      }
    } else {
      if (!phaseCompletedAlreadyAudited) {
        emitAudit(pd, "PHASE_COMPLETED", {
          "From phase": stage.phase,
          "To phase": "(end)",
          "Stages completed": String(countCheckboxes(content, "completed")),
        });
      }
      if (!phaseVerifiedAlreadyAudited) {
        emitAudit(pd, "PHASE_VERIFIED", {
          "Phase boundary": boundary,
        });
      }
      if (!workflowCompletedAlreadyAudited) {
        emitAudit(pd, "WORKFLOW_COMPLETED", {
          Scope: scope,
          Details: `Scope: ${scope}, final stage ${slug} skipped`,
          Reason: reason,
          ...workflowUsageFields,
        });
      }
    }
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }
  // The stage the person asked to skip spends what they typed for it, as a
  // Unit's step does.
  if (isPersonAskedSkipReason(reason)) clearGateWords(pd);

  writeStateFile(pd, content);
  if (!nextStage) {
    const completedSelection = resolveWorkflowSelection(pd);
    const completedIntentDir = completedSelection.intent;
    if (completedIntentDir) {
      updateIntentStatus(
        pd,
        completedIntentDir,
        "complete",
        completedSelection.space,
      );
    }
  }
  printLine(JSON.stringify({
    slug,
    new_state: "skipped",
    started: nextStage?.slug ?? null,
    workflow_completed: nextStage === null,
    recovered: wasSkipped || skipAlreadyAudited,
    timestamp,
  }));
  });
}

// resume — read-only re-entry marker used by the orchestrator's resume path.
// Returns structured JSON the orchestrator can branch on, including compaction
// detection (was the most recent audit event SESSION_COMPACTED without any
// subsequent stage activity?). Session-level SESSION_RESUMED emission is the
// SessionStart hook's job, NOT this tool — this is a pure reader.
function handleResume(_args: string[]): void {
  const pd = resolveProjectDir(projectDir);
  const content = readStateFile(pd);
  const currentStage = getField(content, "Current Stage") || "unknown";
  const status = getField(content, "Status") || "unknown";
  const phase = getField(content, "Lifecycle Phase") || "unknown";
  const scope = getField(content, "Scope") || "unknown";
  const activeAgent = getField(content, "Active Agent") || "unknown";
  const nextStage = getField(content, "Next Stage") || "none";

  // Stage-level gate awareness — tells the orchestrator whether the user is
  // the blocker on this stage (awaiting approval / revising).
  const checkboxes = parseCheckboxes(content);
  const currentCb = checkboxes.find((c) => c.slug === currentStage);
  const gateState = currentCb?.state ?? "unknown";

  // Compaction detection — scan the tail of audit.md for a SESSION_COMPACTED
  // event that has no subsequent stage activity. The orchestrator uses this
  // to surface the compaction-awareness prompt without a fragile shell pipeline.
  let compactionPending = false;
  try {
    // Merge across per-clone audit shards (single shard in the common case).
    const raw = readAllAuditShards(pd);
    if (raw.length > 0) {
      // Read last ~400 lines (enough to cover ~30 events' worth of blocks)
      const tailLines = raw.split("\n").slice(-400);
      const tail = tailLines.join("\n");
      // Find the index of the last SESSION_COMPACTED event
      const lastCompactIdx = tail.lastIndexOf("**Event**: SESSION_COMPACTED");
      if (lastCompactIdx !== -1) {
        const after = tail.slice(lastCompactIdx);
        // Any stage activity OR explicit recovery after the compaction?
        // STAGE_STARTED / STAGE_COMPLETED / GATE_APPROVED / SESSION_RESUMED
        // are normal progress; RECOVERY_COMPLETED is the explicit "user saw
        // the compaction prompt and chose how to proceed" signal.
        const hasActivity =
          /\*\*Event\*\*: (STAGE_STARTED|STAGE_COMPLETED|GATE_APPROVED|SESSION_RESUMED|RECOVERY_COMPLETED)/.test(
            after
          );
        compactionPending = !hasActivity;
      }
    }
  } catch {
    // Audit read failures are non-fatal — default to false, orchestrator
    // will use the standard resume flow.
  }

  // Unit-level checkpoint (issue 681 claim 2): a resumed session must land on
  // the exact unit stopping point, not just the stage. Read from the runtime
  // mirror fields the `unit` verb maintains; absent on stage-level workflows.
  const activeUnit = getField(content, "Active Unit");
  const unitState = getField(content, "Unit State");

  printLine(
    JSON.stringify({
      resumed: true,
      current_stage: currentStage,
      phase,
      status,
      scope,
      active_agent: activeAgent,
      next_stage: nextStage,
      gate_state: gateState,
      compaction_pending: compactionPending,
      ...(activeUnit
        ? {
            active_unit: activeUnit,
            unit_state: unitState ?? "in-progress",
            unit_pause_reason: getField(content, "Unit Pause Reason") ?? undefined,
            unit_next_action: getField(content, "Unit Next Action") ?? undefined,
          }
        : {}),
    })
  );
}

// acknowledge-compaction --choice <continue|review|restart>
//
// Called by the orchestrator's compaction-awareness flow AFTER the user picks
// Continue / Review / Restart in response to a pending SESSION_COMPACTED event.
// Emits RECOVERY_COMPLETED to record that the user was presented with the
// prompt and made a choice — closing the "compaction detected but not yet
// handled" window. Refuses if `handleResume` would report compaction_pending=false,
// so the event is only emitted when the flow is genuinely recovering.
function handleAcknowledgeCompaction(args: string[]): void {
  const pd = resolveProjectDir(projectDir);
  let choice = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--choice" && i + 1 < args.length) {
      choice = args[i + 1];
      i++;
    }
  }
  if (!choice) {
    error(
      "Usage: aidlc-state.ts acknowledge-compaction --choice <continue|review|restart>"
    );
  }
  if (!["continue", "review", "restart"].includes(choice)) {
    error(`Invalid --choice: ${choice}. Valid: continue, review, restart`);
  }

  const content = readStateFile(pd);
  const currentStage = getField(content, "Current Stage") || "unknown";

  // Only emit if compaction is pending. This prevents spurious
  // RECOVERY_COMPLETED events when the orchestrator calls acknowledge unnecessarily.
  let compactionPending = false;
  try {
    const raw = readAllAuditShards(pd);
    if (raw.length > 0) {
      const tail = raw.split("\n").slice(-400).join("\n");
      const lastCompactIdx = tail.lastIndexOf("**Event**: SESSION_COMPACTED");
      if (lastCompactIdx !== -1) {
        const after = tail.slice(lastCompactIdx);
        compactionPending =
          !/\*\*Event\*\*: (STAGE_STARTED|STAGE_COMPLETED|GATE_APPROVED|SESSION_RESUMED|RECOVERY_COMPLETED)/.test(
            after
          );
      }
    }
  } catch {
    // Audit unreadable — nothing to recover.
  }

  if (!compactionPending) {
    error(
      "No pending compaction to acknowledge (latest SESSION_COMPACTED already followed by stage activity or recovery)."
    );
  }

  emitAudit(pd, "RECOVERY_COMPLETED", {
    Choice: choice,
    "Current Stage": currentStage,
  });

  printLine(
    JSON.stringify({ acknowledged: true, choice, current_stage: currentStage })
  );
}

// practices-event --type <discovered|override|empty> [--field "K: V"]...
// Emits a PRACTICES_* audit event from tool code (not stage prose).
// Required by the audit-first invariant: every audit event must originate
// in .ts code so t48's emitter-pairing check passes. Called by the
// practices-discovery stage for discovery and advisory fallback events.
// PRACTICES_AFFIRMED is reserved for practices-promote, which atomically pairs
// it with the state timestamp after both memory targets are written.
function handlePracticesEvent(args: string[]): void {
  const pd = resolveProjectDir(projectDir);
  let eventTypeArg = "";
  const fields: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--type" && i + 1 < args.length) {
      eventTypeArg = args[i + 1];
      i++;
    } else if (args[i] === "--field" && i + 1 < args.length) {
      const kv = args[i + 1];
      const idx = kv.indexOf(":");
      if (idx > 0) {
        const key = kv.slice(0, idx).trim();
        const value = kv.slice(idx + 1).trim();
        fields[key] = value;
      }
      i++;
    }
  }
  if (!eventTypeArg) {
    error(
      'Usage: aidlc-state.ts practices-event --type <discovered|override|empty> [--field "Key: Value"]...'
    );
  }
  // Explicit literal-string emitAudit calls per --type so t48's
  // emitter-pairing check (which scans for `emitAudit(... "EVENT_NAME")`
  // literals) finds each event at a real call site.
  //
  // --type empty handles the orchestrator's layer-3 fallback path (when
  // extractMarkdownSection returns "" and the orchestrator falls back to
  // scope-hardcoded defaults). Advisory-only — does not block execution.
  // The `override` case is reused by the orchestrator with --field "Reason:
  // bolt-plan-marker-conflict" + --field "Practices Stance: ..." +
  // --field "Bolt-Plan Marker: ..." + --field "Bolt slug: ..." for the
  // orchestrator-overrides-bolt-plan-marker semantic. The write-failure path
  // uses --field "Reason: write-failure-..." — same event, distinct Reason
  // field (discriminator-field disambiguation, no
  // audit-count bump).
  let emittedEvent: string;
  switch (eventTypeArg) {
    case "discovered":
      emitAudit(pd, "PRACTICES_DISCOVERED", fields);
      emittedEvent = "PRACTICES_DISCOVERED";
      break;
    case "affirmed":
      error(
        "PRACTICES_AFFIRMED is reserved for practices-promote so the audit receipt cannot be minted without successful memory promotion."
      );
      return;
    case "override":
      emitAudit(pd, "PRACTICES_OVERRIDE", fields);
      emittedEvent = "PRACTICES_OVERRIDE";
      break;
    case "empty":
      emitAudit(pd, "PRACTICES_SECTION_EMPTY", fields);
      emittedEvent = "PRACTICES_SECTION_EMPTY";
      break;
    default:
      error(
        `Invalid --type: ${eventTypeArg}. Must be discovered, override, or empty.`
      );
      return;
  }
  printLine(
    JSON.stringify({ emitted: emittedEvent, fields_count: Object.keys(fields).length })
  );
}

// The rules Approve at Practices Discovery adds to project.md: the list items
// under the draft's `## Mandated` and `## Forbidden`, a wrapped line joined to
// its item (prose, a "None.", a nested list, a quote, code and comments are no
// rule), less the rules that heading of project.md already holds. The gate
// names these and practices-promote writes them, so the person approves
// exactly what is written. A terminal `(affirmed <date>)` stamp is provenance,
// not rule identity: an existing rule keeps its original date.
export function practicesRulesToAdd(
  discoveredRules: string,
  projectMd: string,
): { mandated: string[]; forbidden: string[] } {
  const ruleText = (text: string): string => text.replace(/(?: \(affirmed \d{4}-\d{2}-\d{2}\))+$/, "");
  const draftRules = (section: string): string[] => {
    const blocks = markdownBlocks(section);
    const visible = projectVisibleMarkdownLines(section, blocks, { preserveIndentedCode: true });
    const items = new Map<number, string[]>();
    blocks.lines.forEach((line, index) => {
      const item = line.containers[0];
      if (line.kind !== "paragraph" || line.containers.length !== 1 || item?.kind !== "listItem") return;
      const text = visible[index].slice(line.contentStart).trim();
      if (text !== "") items.set(item.id, [...(items.get(item.id) ?? []), text]);
    });
    return [...items.values()].map((parts) => ruleText(parts.join(" "))).filter((rule) => rule !== "");
  };
  // project.md as its writers have left it: one rule a line, with or without a
  // list marker.
  const heldRules = (section: string): string[] =>
    section
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("<!--") && !l.startsWith("#"))
      .map((l) => ruleText(l.replace(/^(?:[-*+]|\d+[.)])\s+/, "")));
  const toAdd = (heading: string): string[] => {
    const held = new Set(heldRules(extractMarkdownSection(projectMd, heading)));
    const rules: string[] = [];
    for (const rule of draftRules(extractMarkdownSection(discoveredRules, heading))) {
      if (held.has(rule)) continue;
      held.add(rule);
      rules.push(rule);
    }
    return rules;
  };
  return { mandated: toAdd("## Mandated"), forbidden: toAdd("## Forbidden") };
}

// practices-branch --file <project.md|team.md|org.md> (--branch <name> | --none):
// what the agent read in that layer's Way of Working words, the branch the work
// merges into or that they name none, recorded where team work reads it
// (recordIntegrationBranch, aidlc-unit.ts). With --repo <repo> --branch <name>:
// the branch that repo's Units start from and are merged back into, as the lead
// named it (recordRepoIntegrationBranch). Rides no event: a branch is the team's
// own words as one exact line, and git keeps the file.
function handlePracticesBranch(args: string[]): void {
  const none = args.includes("--none");
  const flags = parseFlags(args.filter((arg) => arg !== "--none"));
  const usage = "Usage: aidlc-state.ts practices-branch --file <project.md|team.md|org.md> (--branch <name> | --none) " +
    "| practices-branch --file <project.md|team.md|org.md> --repo <repo> --branch <name>";
  if (!flags.file || none === (flags.branch !== undefined) || (flags.repo !== undefined && none)) error(usage);
  let recorded: ReturnType<typeof recordIntegrationBranch> | ReturnType<typeof recordRepoIntegrationBranch>;
  try {
    const pd = resolveProjectDir(projectDir);
    recorded = flags.repo !== undefined
      ? recordRepoIntegrationBranch(pd, flags.file, flags.repo, flags.branch!)
      : recordIntegrationBranch(pd, flags.file, none ? null : flags.branch);
  } catch (e) {
    error(errorMessage(e));
  }
  printLine(JSON.stringify(recorded));
}

// practices-promote --team-practices <path> --discovered-rules <path>
//                   [--affirming-user <name>] [--target-dir <path>]
//
// Cross-row promotion of affirmed practices into the team-authored method
// files. Reads two draft files from the active intent's practices-discovery
// and applies them deterministically to the relocated method files the
// resolver reads (aidlc/spaces/<space>/memory/, neutral names):
//
//   memory/team.md ........... replaceSection × 5 (Way of Working,
//                              Walking Skeleton, Testing Posture,
//                              Deployment, Code Style)
//   memory/project.md ........ appendUnderHeading × 2 (Mandated,
//                              Forbidden), each rule stamped
//                              with `(affirmed YYYY-MM-DD)`
//
// A heading either file lacks is added at its end before the write
// (ensureHeading): a space made by `space create` starts both as one line.
//
// Atomicity:
//   1. Validate every declared support contribution (fail before any write).
//   2. Read both drafts (fail closed before any write).
//   3. Read both targets (fail closed if either missing).
//   4. Build new contents in memory.
//   5. Write project.md first (smaller, more constrained).
//   6. Write team.md second.
//   7. On success → emit PRACTICES_AFFIRMED.
//   8. On any failure → emit PRACTICES_OVERRIDE with the failure reason
//      and rethrow so the caller halts the gate.
//
// Why this exists: when stage prose tells the LLM to write to the method
// files directly, the LLM (running non-interactively under `claude -p`)
// hallucinates a sensitive-file permission policy that does not actually
// exist. The orchestrator then halts at "awaiting-approval" and emits
// PRACTICES_OVERRIDE without ever attempting the write — the workflow
// bricks. Routing the writes through a tool subcommand removes the LLM's
// judgment from the path: the path is never the LLM's write target, so the
// hallucinated policy never fires.
function handlePracticesPromote(args: string[]): void {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--") && i + 1 < args.length) {
      flags[a.slice(2)] = args[i + 1];
      i++;
    }
  }
  if (!flags["team-practices"] || !flags["discovered-rules"]) {
    error(
      'Usage: aidlc-state.ts practices-promote --team-practices <path> --discovered-rules <path> [--affirming-user <name>] [--target-dir <path>]'
    );
  }

  const pd = resolveProjectDir(projectDir);
  // The affirmed practices land in the relocated method files the resolver
  // reads — team.md / project.md under aidlc/spaces/<space>/memory/ (neutral
  // names, no `aidlc-` prefix). memoryDirFor() derives the path from the SAME
  // MEMORY_SEGMENTS loadRules() reads from, so this writer and the reader can
  // never drift (P5 relocated the reader; P6 closes the seam here). --target-dir
  // lets tests point the writes at a fixture memory dir; it defaults to the
  // project's resolved memory dir.
  const targetRoot = flags["target-dir"] ?? memoryDirFor(pd);
  const teamMdPath = join(targetRoot, "team.md");
  const guardrailsPath = join(targetRoot, "project.md");
  // Both files are read and written through no link: a linked memory folder,
  // a linked folder above it, or a linked team.md / project.md would take the
  // save outside the project. The project is the anchor; a --target-dir the
  // caller named is its own anchor.
  const targetAnchor = flags["target-dir"] ?? pd;
  const targetRel = flags["target-dir"] === undefined ? relative(pd, targetRoot) : "";
  const teamMdRel = join(targetRel, "team.md");
  const guardrailsRel = join(targetRel, "project.md");

  const today = isoTimestamp().slice(0, 10);
  const sectionsWritten: string[] = [];
  const rulesAppended = { mandated: 0, forbidden: 0 };

  const fail = (reason: string): never => {
    try {
      emitAudit(pd, "PRACTICES_OVERRIDE", {
        Reason: reason,
      });
    } catch {
      // If audit emission itself fails, surface the original reason.
    }
    error(`practices-promote failed: ${reason}`);
    throw new Error(reason); // unreachable; error() exits, but TS needs this
  };

  // Step 0: A link on the way to either file stops the save before anything
  // reads them; the rules Step 1 loads include both.
  let teamMdTarget = "";
  let guardrailsTarget = "";
  try {
    teamMdTarget = recordFileTargetOrThrow(targetAnchor, teamMdRel);
    guardrailsTarget = recordFileTargetOrThrow(targetAnchor, guardrailsRel);
  } catch (e) {
    fail(
      memoryLinkRefusal(targetAnchor, teamMdRel, "practices-promote") ??
        memoryLinkRefusal(targetAnchor, guardrailsRel, "practices-promote") ??
        `nothing was saved: team.md and project.md in ${targetRoot} could not be reached (${errorMessage(e)}).`
    );
  }

  // Step 1: Revalidate the hub-and-spoke evidence immediately before the
  // cross-row memory write. The gate-open report checks the same contract
  // before asking the human, but a file can be deleted or malformed while the
  // gate is open. Promotion is the irreversible seam, so it fails closed too.
  // With every note gone the open gate reads as a stage its lead worked alone
  // (supportAgentsAtOpenGate), so that alone is not caught here.
  const teamPracticesPath = flags["team-practices"];
  const discoveredRulesPath = flags["discovered-rules"];
  const practicesStage = findStageBySlug("practices-discovery");
  if (!practicesStage) {
    fail("practices-discovery is absent from the compiled stage graph");
  }
  const draftDir = dirname(teamPracticesPath);
  if (dirname(discoveredRulesPath) !== draftDir) {
    fail("team-practices and discovered-rules drafts must share one stage directory");
  }
  // Honour the collaborators switch: a lead-only practices-discovery run (the
  // `collaborators` ceremony off for this scope) has no spokes and therefore no
  // contribution files to revalidate. Same switch owner the gate and dispatch
  // read, so promotion can never demand evidence the stage never produced.
  const missingContributions: string[] = [];
  for (const agent of effectiveSupportAgentsForProject(pd, practicesStage!)) {
    const contribution = join(draftDir, "contributions", `${agent}.md`);
    let firstLine = "";
    try {
      firstLine = readFileSync(contribution, "utf-8").split("\n", 1)[0].trim();
    } catch {
      missingContributions.push(`${agent} (no contribution file)`);
      continue;
    }
    if (firstLine !== `**Collaborator:** ${agent}`) {
      missingContributions.push(`${agent} (missing identity-marker first line)`);
    }
  }
  if (missingContributions.length > 0) {
    fail(
      "ensemble evidence is incomplete: " + missingContributions.join("; "),
    );
  }

  // Step 2: Read both drafts.
  if (!existsSync(teamPracticesPath))
    fail(`team-practices draft not found: ${teamPracticesPath}`);
  if (!existsSync(discoveredRulesPath))
    fail(`discovered-rules draft not found: ${discoveredRulesPath}`);

  let teamPracticesDraft: string;
  let discoveredRulesDraft: string;
  try {
    teamPracticesDraft = readFileSync(teamPracticesPath, "utf-8").replaceAll("\r\n", "\n");
    discoveredRulesDraft = readFileSync(discoveredRulesPath, "utf-8").replaceAll("\r\n", "\n");
  } catch (e) {
    fail(`could not read drafts: ${errorMessage(e)}`);
    return;
  }

  // Step 3: Read both target files. Fail closed if either is missing.
  if (!existsSync(teamMdPath)) fail(`team.md not found at ${teamMdPath}`);
  if (!existsSync(guardrailsPath))
    fail(`project.md not found at ${guardrailsPath}`);

  let teamMd: string;
  let guardrailsMd: string;
  let teamNewline: string;
  let guardrailsNewline: string;
  try {
    teamMd = readRegularFileNoFollowOrThrow(teamMdTarget, "team.md").toString("utf-8");
    guardrailsMd = readRegularFileNoFollowOrThrow(guardrailsTarget, "project.md").toString("utf-8");
    teamNewline = newlineOf(teamMd);
    guardrailsNewline = newlineOf(guardrailsMd);
    teamMd = teamMd.replaceAll("\r\n", "\n");
    guardrailsMd = guardrailsMd.replaceAll("\r\n", "\n");
  } catch (e) {
    fail(
      memoryLinkRefusal(targetAnchor, teamMdRel, "practices-promote") ??
        memoryLinkRefusal(targetAnchor, guardrailsRel, "practices-promote") ??
        `could not read targets: ${errorMessage(e)}`
    );
    return;
  }

  // Step 4a: Build new team.md by section-replacing each of the five
  // sections. team.md uses Title Case headings; the draft mirrors that
  // shape.
  const TEAM_SECTIONS = [
    "## Way of Working",
    "## Walking Skeleton",
    "## Testing Posture",
    "## Deployment",
    "## Code Style",
  ];
  let newTeamMd = teamMd;
  for (const heading of TEAM_SECTIONS) {
    let draftSection = extractMarkdownSection(teamPracticesDraft, heading);
    if (draftSection === "") {
      // Section absent from draft → leave the live file's section alone.
      // Useful for partial re-runs that only change one practice area.
      continue;
    }
    // team.md gets only a Testing Posture the Code Generation renderer reads:
    // a Methodology given with its reasons is split into the bare value and a
    // `Methodology evidence` line; one that cannot be read stops here, before
    // any write.
    if (heading === "## Testing Posture") {
      const promotable = promotableTestingPosture(draftSection);
      if (promotable.problem !== null) {
        fail(promotable.problem);
        return;
      }
      draftSection = promotable.section;
    }
    try {
      newTeamMd = replaceSection(ensureHeading(newTeamMd, heading), heading, draftSection);
      sectionsWritten.push(heading.slice(3));
    } catch (e) {
      fail(
        `replaceSection failed on team.md for "${heading}": ${errorMessage(e)}`
      );
      return;
    }
  }
  // A section written here that ends the file ends it with one newline, so an
  // added section leaves no blank line at the end of the file.
  const lastHeading = [...newTeamMd.matchAll(/^## ([^\n]*)$/gm)].at(-1)?.[1];
  if (lastHeading !== undefined && sectionsWritten.includes(lastHeading)) {
    newTeamMd = newTeamMd.replace(/\n+$/, "\n");
  }

  // Step 4b: Build new project-guardrails.md by appending, under the matching
  // heading with a date stamp, exactly the rules the gate named.
  const rulesToAdd = practicesRulesToAdd(discoveredRulesDraft, guardrailsMd);
  let newGuardrailsMd = guardrailsMd;
  for (const [heading, kind] of [["## Mandated", "mandated"], ["## Forbidden", "forbidden"]] as const) {
    for (const rule of rulesToAdd[kind]) {
      try {
        newGuardrailsMd = appendUnderHeading(ensureHeading(newGuardrailsMd, heading), heading, `- ${rule} (affirmed ${today})\n`);
        rulesAppended[kind]++;
      } catch (e) {
        fail(`appendUnderHeading failed on ${heading.slice(3)}: ${errorMessage(e)}`);
        return;
      }
    }
  }

  // Step 5 & 6: Write project.md first, then team.md.
  // If the project write fails, team.md is untouched. If the team write
  // fails after project succeeded, we surface that as PRACTICES_OVERRIDE and
  // the user re-enters the gate. Identical project rules are deduplicated
  // above, so a retry cannot accumulate copies after this partial-write path.
  try {
    writeRecordFileNoFollow(targetAnchor, guardrailsRel, newGuardrailsMd.replaceAll("\n", guardrailsNewline), { keepMode: true });
  } catch (e) {
    fail(`writing project.md failed: ${errorMessage(e)}`);
    return;
  }
  try {
    writeRecordFileNoFollow(targetAnchor, teamMdRel, newTeamMd.replaceAll("\n", teamNewline), { keepMode: true });
  } catch (e) {
    fail(
      `writing team.md failed AFTER project.md was written: ${errorMessage(e)}`
    );
    return;
  }

  // Step 7: Emit PRACTICES_AFFIRMED and record the matching state timestamp in
  // one audit-locked transaction. The promotion tool owns both facts; leaving a
  // follow-up generic `set` to stage prose would let the timestamp be omitted or
  // forged independently of a successful promotion.
  let affirmedAt = "";
  try {
    withAuditLock(pd, () => {
      let state = readStateFile(pd);
      affirmedAt = emitAudit(pd, "PRACTICES_AFFIRMED", {
        "Affirming User": flags["affirming-user"] ?? "unknown",
        "Sections Written": sectionsWritten.join(", "),
        "Mandated Rules Appended": String(rulesAppended.mandated),
        "Forbidden Rules Appended": String(rulesAppended.forbidden),
      });
      // setOrInsertField, not setField: on a state file missing the row (a
      // hand-edited or pre-field file) setField silently no-ops, and the
      // approve gate that requires this timestamp would then refuse forever
      // while its remediation ("run practices-promote") keeps no-opping.
      state = setOrInsertField(
        state,
        "## Project Information",
        "Practices Affirmed Timestamp",
        affirmedAt,
      );
      state = setField(state, "Last Updated", affirmedAt);
      writeStateFile(pd, state);
    });
  } catch (e) {
    fail(
      `audit/state commit failed AFTER both files were written: ${errorMessage(e)}`
    );
    return;
  }

  printLine(
    JSON.stringify({
      emitted: "PRACTICES_AFFIRMED",
      sections_written: sectionsWritten,
      mandated_appended: rulesAppended.mandated,
      forbidden_appended: rulesAppended.forbidden,
      affirmed_at: affirmedAt,
      team_md: teamMdPath,
      project_guardrails: guardrailsPath,
    })
  );
}

// reuse-artifact <slug> --decision <keep|modify|redo> --artifacts <csv>
//   [--unit <unit>] [--repo <repo>] [--single]
function handleReuseArtifact(args: string[]): void {
  if (args.length < 1)
    error("Usage: aidlc-state.ts reuse-artifact <slug> --decision <keep|modify|redo> --artifacts <csv> [--unit <unit>] [--repo <repo>] [--single]");
  const slug = args[0];
  const rest = args.slice(1);
  const decision = getFlagValue(rest, "--decision");
  const artifacts = getFlagValue(rest, "--artifacts");
  const repoFlag = getFlagValue(rest, "--repo");
  // The engine's own {unit-name}, as an isolated step leaves it, names no Unit.
  const unitGiven = getFlagValue(rest, "--unit");
  const unitFlag = unitGiven === UNIT_NAME_PLACEHOLDER ? undefined : unitGiven;
  const singleRun = rest.includes("--single");
  if (unitFlag !== undefined && unitFlag !== null && !UNIT_NAME_REGEX.test(unitFlag)) error(`Invalid Unit name: ${unitFlag}`);
  if (!decision) error("Missing --decision <keep|modify|redo>");
  if (!artifacts) error("Missing --artifacts <csv>");

  if (!["keep", "modify", "redo"].includes(decision)) {
    error(`Invalid decision: ${decision}. Must be keep, modify, or redo.`);
  }

  // Validate stage exists in graph (adversarial finding C: reuse-artifact
  // was accepting any slug). This prevents orphan ARTIFACT_REUSED emissions
  // against non-existent stages.
  const stage = findStageBySlug(slug);
  if (!stage) error(`Unknown stage: ${slug}`);

  const pd = resolveProjectDir(projectDir);
  // With no registered repo, the project root's store goes by the name
  // codekb-path prints; that name as --repo is the root.
  const repo = repoFlag && slug === "reverse-engineering" && intentRepos(pd).length === 0 &&
      repoFlag === codekbRepoName(pd)
    ? undefined
    : repoFlag;
  if (singleRun) {
    if (!singleStageAttemptIsOpen(pd, slug)) {
      error(
        `Cannot record isolated reuse for "${slug}": run next --stage ${slug} --single first.`,
      );
    }
    if (
      slug === "reverse-engineering" &&
      decision === "keep"
    ) {
      const repos = intentRepos(pd);
      if (repos.length > 0) {
        if (!repo) {
          error(
            `Cannot record isolated reverse-engineering reuse: this intent records repository identity; pass --repo <repo>.`,
          );
        }
        if (!repos.includes(repo)) {
          error(
            `Cannot record isolated reverse-engineering reuse: repo "${repo}" is not registered for this intent (${repos.join(", ")}).`,
          );
        }
      } else if (repo) {
        error(
          "Cannot record isolated reverse-engineering reuse: this intent has no registered repo identity; omit --repo.",
        );
      }
      const resolvedRepo = repo ?? codekbRepoName(pd);
      const expected = `${relativeCodekbDir(pd, resolvedRepo)}/`;
      if (artifacts.trim().replaceAll("\\", "/") !== expected) {
        error(
          `Cannot record isolated reverse-engineering reuse: --artifacts must be the exact current store ${expected}.`,
        );
      }
      if (!codekbStoreIsCurrent(pd, resolvedRepo)) {
        error(
          `Cannot record isolated reverse-engineering reuse for "${resolvedRepo}": the CodeKB store is not CURRENT. Rescan it instead.`,
        );
      }
      const artifactInspection = inspectRequiredArtifactInstances(
        pd,
        stage,
        { codekbRepos: [resolvedRepo] },
      );
      if (!artifactInspection.ok) {
        error(
          `Cannot record isolated reverse-engineering reuse for "${resolvedRepo}": ` +
            `the required CodeKB artifact set is incomplete or invalid (${artifactInspection.failures.map((failure) => failure.path).join(", ")}). Rescan it instead.`,
        );
      }
    }
  }

  try {
    emitAudit(pd, "ARTIFACT_REUSED", artifactReusedFields(pd, stage, {
      decision, artifacts, ...(unitFlag ? { unit: unitFlag } : {}), ...(repo ? { repo } : {}), single: singleRun,
    }));
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  printLine(JSON.stringify({
    slug,
    decision,
    artifacts,
    ...(repo ? { repo } : {}),
    ...(singleRun ? { single: true } : {}),
    emitted: "ARTIFACT_REUSED",
  }));
}

function handleLookup(args: string[]): void {
  if (args.length < 1) error("Usage: aidlc-state.ts lookup <subcommand> [args...]");
  const sub = args[0];
  const subArgs = args.slice(1);

  switch (sub) {
    case "phase-of": {
      if (subArgs.length < 1) error("Usage: lookup phase-of <slug>");
      const stage = resolveStage(subArgs[0]);
      if (!stage) error(`Unknown stage: ${subArgs[0]}`);
      printLine(stage.phase);
      break;
    }
    case "next-stage": {
      if (subArgs.length < 2) error("Usage: lookup next-stage <slug> <scope>");
      // Thread the live state file (when one exists) so the projection honours
      // per-stage suffix overrides (a recomposed plan) and [x]/[S] checkboxes,
      // matching the advance/finalize walks. A stateless workspace still
      // answers from the static grid (read-only either way).
      let stateForWalk: string | undefined;
      try {
        const pd = resolveProjectDir(projectDir);
        stateForWalk = readStateFile(pd);
      } catch {
        stateForWalk = undefined;
      }
      const next = nextInScopeStage(subArgs[0], subArgs[1], stateForWalk);
      printLine(next ? next.slug : "none");
      break;
    }
    case "agent-for": {
      if (subArgs.length < 1) error("Usage: lookup agent-for <slug>");
      const stage = resolveStage(subArgs[0]);
      if (!stage) error(`Unknown stage: ${subArgs[0]}`);
      printLine(stage.lead_agent);
      break;
    }
    case "number-of": {
      if (subArgs.length < 1) error("Usage: lookup number-of <slug>");
      const stage = resolveStage(subArgs[0]);
      if (!stage) error(`Unknown stage: ${subArgs[0]}`);
      printLine(stage.number);
      break;
    }
    case "stages-in-scope": {
      if (subArgs.length < 1) error("Usage: lookup stages-in-scope <scope>");
      const stages = stagesInScope(subArgs[0]);
      if (stages.length === 0) error(`Unknown scope: ${subArgs[0]}`);
      printLine(JSON.stringify(stages));
      break;
    }
    case "first-in-phase": {
      if (subArgs.length < 2) error("Usage: lookup first-in-phase <phase> <scope>");
      const stage = firstInScopeStageOfPhase(subArgs[0], subArgs[1]);
      printLine(stage ? stage.slug : "none");
      break;
    }
    case "validate-stage": {
      if (subArgs.length < 1) error("Usage: lookup validate-stage <slug-or-number>");
      const stage = resolveStage(subArgs[0]);
      if (!stage) {
        printLine(JSON.stringify({ valid: false, input: subArgs[0] }));
      } else {
        printLine(
          JSON.stringify({
            valid: true,
            slug: stage.slug,
            number: stage.number,
            name: stage.name,
            phase: stage.phase,
            lead_agent: stage.lead_agent,
          })
        );
      }
      break;
    }
    case "validate-phase": {
      if (subArgs.length < 1) error("Usage: lookup validate-phase <phase-or-number>");
      const input = subArgs[0].toLowerCase();
      const phase =
        PHASE_NUMBERS[input] ||
        ((PHASES as readonly string[]).includes(input) ? input : null);
      if (!phase) {
        printLine(JSON.stringify({ valid: false, input: subArgs[0] }));
      } else {
        const phaseNumber = Object.entries(PHASE_NUMBERS).find(([_, v]) => v === phase)?.[0];
        printLine(
          JSON.stringify({
            valid: true,
            canonical: phase,
            number: phaseNumber,
            display: phase.toUpperCase(),
          })
        );
      }
      break;
    }
    case "source-changes": {
      if (subArgs.length > 1) error("Usage: lookup source-changes [<unit>]");
      const unit = subArgs[0] ?? null;
      const pd = resolveProjectDir(projectDir);
      if (unit !== null) {
        const unitNameError = validateUnitName(unit);
        if (unitNameError) error(unitNameError);
        // A name that is no Unit of this work would be answered from the stage's start.
        const dag = resolveBoltDag(pd);
        if (dag.state === "ok" && !dag.units.includes(unit)) {
          error(`No Unit named ${unit} in this work. Its Units: ${dag.units.join(", ")}.`);
        }
      }
      printLine(JSON.stringify(sourceChangesSinceBuildStart(pd, unit)));
      break;
    }
    default:
      error(
        `Unknown lookup subcommand: ${sub}. Valid: phase-of, next-stage, agent-for, number-of, stages-in-scope, first-in-phase, validate-stage, validate-phase, source-changes`
      );
  }
}

// --- State fork/merge ---
//
// Per-Bolt state isolation for Construction worktrees. fork copies main state
// to <worktreePath>/aidlc-docs/aidlc-state.md on Bolt start; merge copies it
// back on gate approval. Strict audit-first per docs/reference/12-state-machine.md
// — the audit-of-intent exception at line 322 is bounded to the three
// WORKTREE_* events because git worktree add has no idempotent re-run path
// under kill-9; state fork/merge are idempotent (re-reading and re-writing a
// file is repeatable), so strict audit-first applies.
//
// Conflict resolution by alphabetical-slug is defence-in-depth, not load-bearing:
// the v7 schema has workflow-level singletons, not per-(Bolt, stage) cells.
// Realistic per-Bolt contention is rare; main wins on workflow-level fields,
// alphabetical-slug only fires as a tiebreak on the artificial case of two
// worktrees flipping the same Construction Stage Progress cell to different
// values.
//
// (SLUG_RE, validateSlug, errorWithSlug, sha256, parseFlags are declared
// near the top of the file so main() can reach them — handlers live below.)

// fork --slug <slug> [--target-dir <path>]
//
// Forks main's aidlc-state.md to <worktreePath>/aidlc-docs/aidlc-state.md.
// Adds slug to main's Bolt Refs list. Decorative Worktree Path on the
// worktree-side state file (recoverable from cwd; debugging breadcrumb only).
function handleFork(args: string[]): void {
  const flags = parseFlags(args);
  const slug = validateSlug(flags.slug);
  const pd = resolveProjectDir(projectDir);

  // The space+intent selector pins this fork to ONE intent end-to-end (vision
  // §5): --intent <record> / --space <name> override the active cursor;
  // omitted -> default-resolution (the active cursor / lone intent). The SAME
  // selector threads main-side state/audit/lock AND the worktree mirror, and
  // MUST match what merge resolves so they touch one record.
  const selection = resolveWorkflowSelection(pd, {
    intent: flags.intent,
    space: flags.space,
  });
  const intent = selection.intent ?? undefined;
  const space = selection.space;
  // recordPrefix is the worktree mirror's relative record dir (null -> the flat
  // legacy mirror, today's behaviour); wtRecord is the resolved record-dir NAME
  // the worktree state file lives under (null -> flat). Resolved on the MAIN
  // side so fork and merge pin to the same intent regardless of the worktree's
  // own cursor.
  const recordPrefix = relativeRecordDir(pd, intent, space);
  // Resolve the intent ONCE, here, BEFORE acquiring the lock. activeIntent maps
  // an omitted (--intent unset) selector to the active cursor / lone record, so
  // `resolvedIntent` is the SAME value the per-intent path helpers (readStateFile
  // / writeStateFile / auditFilePath) resolve internally. Threading the RAW
  // flags.intent to the lock instead would key the __workspace__ sentinel on the
  // omitted path while the writes target the resolved per-intent shard — LOCK !=
  // WRITE, the exact lost-update race the lock exists to prevent (a concurrent
  // explicit-intent op on the same shard would hold a DIFFERENT lock). So we use
  // `resolvedIntent` for the wrapping lock AND every main-side read/write/audit
  // below. `wtRecord` is the same value (kept as a distinct name for the
  // worktree-mirror write, whose null->flat semantics read clearer there).
  const resolvedIntent = selection.intent ?? undefined;
  const wtRecord = resolvedIntent;
  // Publish the resolved lock context so any errorWithSlug fired inside the
  // per-intent withAuditLock below routes ERROR_LOGGED to the bucket we hold
  // (see error()/emitError). Cleared after the transaction.
  lockIntent = resolvedIntent;
  lockSpace = space;

  // target-dir lets tests point fork at a fixture worktree-parent. Defaults
  // to the selected intent's canonical Bolt directory.
  let wtPath: string;
  try {
    wtPath = flags["target-dir"] ?? resolveBoltIdentity(pd, slug, selection).dir;
  } catch (e) {
    if (e instanceof BoltIdentityError) errorWithSlug(slug, e.message);
    throw e;
  }
  requireLiveClaimForTeamUnit(pd, slug, {
    intent,
    space,
    walkingSkeletonMain: args.includes("--walking-skeleton-main"),
  });

  if (!existsSync(wtPath)) {
    errorWithSlug(slug, `worktree directory does not exist: ${wtPath}. Run aidlc-worktree create first.`);
  }

  // mkdir BEFORE acquiring the lock. A read-only-fs mkdir failure must not
  // leave a phantom STATE_FORKED row, and acquiring the lock for a doomed
  // operation just delays the failure.
  const wtDocsDir = worktreeDocsDir(wtPath, recordPrefix);
  try {
    mkdirSync(wtDocsDir, { recursive: true });
  } catch (e) {
    errorWithSlug(slug, `failed to create ${wtDocsDir}: ${errorMessage(e)}`);
  }

  // Hold the audit lock across the whole transaction so:
  //   - the dedup-check / emit / write are atomic against concurrent forks
  //     (no two forks for the same slug can both pass the dedup check);
  //   - the audit row only emits when we know the write will land cleanly
  //     (no phantom STATE_FORKED on duplicate-slug or stale-state failures);
  //   - process.exit() inside the body still releases the lock dir via
  //     withAuditLock's exit-handler safety net (Bun's process.exit skips
  //     `finally`, which would otherwise poison the project for ~5s).
  let srcSha: string;
  let enteredAuditTransaction = false;
  try {
    // Lock the SAME per-intent bucket the inner state/audit writes target
    // (resolvedIntent+space threaded), NOT the __workspace__ sentinel — without
    // this the transaction serializes every intent's fork on one workspace lock
    // (the P3 shared-lock cliff) and intent-create/migration would block unrelated
    // forks. resolvedIntent (not raw flags.intent) makes LOCK == WRITE even when
    // --intent is omitted (both resolve to the active record).
    srcSha = withAuditLock(pd, () => {
    enteredAuditTransaction = true;
    let mainContent: string;
    try {
      mainContent = readStateFile(pd, resolvedIntent, space);
    } catch (e) {
      errorWithSlug(slug, `failed to read main state: ${errorMessage(e)}`);
      return ""; // unreachable
    }
    assertWorkflowNotArchived(mainContent, "fork");
    const sha = sha256(mainContent);

    // Dedup BEFORE emit: if the slug is already in Bolt Refs, fail without
    // emitting a phantom audit row. Neither merge nor worktree discard clears
    // a stale entry (merge needs the slug's worktree), so the line names the
    // hand edit only.
    const currentRefs = getField(mainContent, "Bolt Refs") ?? "";
    if (parseRefsList(currentRefs).includes(slug)) {
      errorWithSlug(slug, `slug already in Bolt Refs (current: ${currentRefs.trim()}). If a prior fork failed mid-operation, remove the stale entry from main state, then retry.`);
    }

    // Append slug to main's Bolt Refs first (the side effect that "registers"
    // the fork). If this fails, no audit, no worktree state — clean recovery.
    let mainNow = mainContent;
    try {
      mainNow = setFieldStrict(mainNow, "Bolt Refs", appendSlug(currentRefs, slug));
    } catch (e) {
      errorWithSlug(slug, `failed to compute updated Bolt Refs: ${errorMessage(e)}`);
    }

    // Audit-first within the locked critical section. Use the unlocked
    // variant since we already hold the lock.
    try {
      appendAuditEntryUnlocked("STATE_FORKED", {
        "Bolt slug": slug,
        "Worktree path": relative(pd, wtPath).replaceAll("\\", "/"),
        "Source state hash": sha,
        "Target state hash": sha, // fork = byte-identical copy
        ...claimAttemptFields(pd, slug),
      }, pd, resolvedIntent, space);
    } catch (e) {
      throw new StateAuditUnavailableError(`[slug=${slug}] audit emission failed: ${errorMessage(e)}`);
    }

    // Write main state with updated Bolt Refs.
    try {
      writeStateFile(pd, mainNow, resolvedIntent, space);
    } catch (e) {
      errorWithSlug(slug, `failed to write main state with updated Bolt Refs: ${errorMessage(e)}`);
    }

    // Write worktree state with the decorative Worktree Path breadcrumb.
    // Done last so a write failure here leaves a recoverable surface: main's
    // Bolt Refs has the slug, audit has the row, but the worktree's state
    // file is missing — doctor reconciles by checking
    // `<worktreePath>/aidlc-docs/aidlc-state.md` existence against Bolt Refs.
    let wtContent = mainContent;
    try {
      wtContent = setFieldStrict(wtContent, "Worktree Path", relative(pd, wtPath).replaceAll("\\", "/"));
    } catch (e) {
      errorWithSlug(slug, `failed to set Worktree Path on worktree state: ${errorMessage(e)}`);
    }
    try {
      // The worktree mirror lives under the SAME record (wtRecord/space) the
      // main side resolved — NOT the worktree's own cursor — so fork and merge
      // read/write one file. wtRecord===undefined -> the flat legacy mirror.
      writeStateFile(wtPath, wtContent, wtRecord, space);
      const scopeStamp = readUnitScopeStamp(pd);
      if (scopeStamp) writeUnitScopeStamp(wtPath, scopeStamp);
    } catch (e) {
      errorWithSlug(slug, `failed to write worktree state at ${wtPath}: ${errorMessage(e)}`);
    }

    return sha;
    }, resolvedIntent, space);
  } catch (e) {
    if (e instanceof StateAuditUnavailableError) throw e;
    if (!enteredAuditTransaction) {
      throw new StateAuditUnavailableError(`[slug=${slug}] ${errorMessage(e)}`);
    }
    // Ordinary failures inside the transaction still use the audited refusal
    // path; only a known unavailable audit skips the second attempt above.
    errorWithSlug(slug, errorMessage(e));
    return; // unreachable
  }
  // Transaction done — clear the lock context so any subsequent sentinel-locked
  // emit in this process keys the sentinel, not a stale per-intent bucket.
  lockIntent = undefined;
  lockSpace = undefined;

  writeOut(
    `${JSON.stringify({
      status: "forked",
      slug,
      worktree_path: wtPath,
      source_state_hash: srcSha,
    })}\n`
  );
}

// merge --slug <slug> [--target-dir <path>]
//
// Merges <worktreePath>/aidlc-docs/aidlc-state.md back to main. Workflow-level
// singletons are kept from main (untouched); Construction Stage Progress cells
// merge from the worktree; alphabetical-slug tiebreak as defence-in-depth.
// Idempotent: re-running for an already-merged slug exits non-zero with a
// clear "already merged" error and emits no second STATE_MERGED row.
function handleMerge(args: string[]): void {
  const flags = parseFlags(args);
  const slug = validateSlug(flags.slug);
  const pd = resolveProjectDir(projectDir);

  // Same selector the fork used -> the SAME intent record on both ends (vision
  // §5). recordPrefix pins the worktree mirror; wtRecord is its record-dir NAME.
  const selection = resolveWorkflowSelection(pd, {
    intent: flags.intent,
    space: flags.space,
  });
  const intent = selection.intent ?? undefined;
  const space = selection.space;
  const recordPrefix = relativeRecordDir(pd, intent, space);
  // Resolve the intent ONCE before locking (same rationale as handleFork):
  // activeIntent maps an omitted selector to the active record, so resolvedIntent
  // == the value the per-intent path helpers resolve internally. Threading it to
  // the wrapping lock AND every main-side read/write/audit makes LOCK == WRITE
  // even when --intent is omitted; raw flags.intent would key the sentinel while
  // the writes hit the per-intent shard (lost-update race). wtRecord is the same
  // value, named for the worktree-mirror read where null->flat reads clearer.
  const resolvedIntent = selection.intent ?? undefined;
  const wtRecord = resolvedIntent;
  // Publish the lock context for the in-transaction error path (see error()).
  lockIntent = resolvedIntent;
  lockSpace = space;

  let wtPath: string;
  try {
    wtPath = flags["target-dir"] ?? resolveBoltIdentity(pd, slug, selection).dir;
  } catch (e) {
    if (e instanceof BoltIdentityError) errorWithSlug(slug, e.message);
    throw e;
  }
  requireLiveClaimForTeamUnit(pd, slug, {
    intent,
    space,
    walkingSkeletonMain: args.includes("--walking-skeleton-main"),
  });
  if (!existsSync(wtPath)) {
    errorWithSlug(slug, `worktree directory does not exist: ${wtPath}.`);
  }
  const wtStatePath = worktreeStateFilePath(wtPath, recordPrefix);
  if (!existsSync(wtStatePath)) {
    errorWithSlug(slug, `worktree state file does not exist: ${wtStatePath}. Was fork run?`);
  }

  // Read worktree state outside the lock — its file isn't shared with peers
  // (each Bolt owns its own worktree state file), so it doesn't need the
  // audit lock for consistency. Read the SAME record the fork wrote.
  const wtContent = readStateFile(wtPath, wtRecord, space);
  const wtSha = sha256(wtContent);
  const wtCheckboxes = parseCheckboxes(wtContent);

  // Hold the audit lock across the entire decide-emit-write transaction so
  // conflict-resolution decisions, the audit Target state hash, and the
  // actual main state write are all consistent with the SAME view of main.
  // Without this, a third concurrent merge landing between our snapshot and
  // our write would cause: (a) the audit Target hash to disagree with the
  // actual post-write SHA, (b) stale Bolt Refs being used to compute the
  // alphabetical tiebreak, and (c) one merge clobbering another's writes.
  let result: { postMergeSha: string; conflictResolutionField: string };
  let enteredAuditTransaction = false;
  try {
    // Lock the per-intent bucket (resolvedIntent+space threaded) the inner
    // writes target — same fix as handleFork: the __workspace__ sentinel would
    // serialize all intents' merges and let intent-create block an unrelated
    // merge (P3 shared-lock cliff). resolvedIntent (not raw flags.intent) makes
    // LOCK == WRITE on the omitted-intent path.
    result = withAuditLock(pd, () => {
    enteredAuditTransaction = true;
    const mainContent = readStateFile(pd, resolvedIntent, space);
    assertWorkflowNotArchived(mainContent, "merge");

    // Idempotency: if slug is not in main's Bolt Refs, this is a re-run after
    // a prior successful merge (or a never-forked slug). Either way, no work
    // to do; emit no second audit row.
    const currentRefs = getField(mainContent, "Bolt Refs") ?? "";
    const refsList = parseRefsList(currentRefs);
    if (!refsList.includes(slug)) {
      errorWithSlug(slug, `already merged: not in Bolt Refs (current: ${currentRefs.trim()})`);
    }

    // Per-field merge rule, computed against the LOCKED snapshot:
    //  - Workflow-level singletons (Project, Project Type, Scope, Start Date,
    //    State Version, Active Agent, Practices Affirmed Timestamp): main
    //    wins. These come straight from `mainContent` untouched.
    //  - Construction Stage Progress checkboxes: take the worktree's value
    //    when the worktree advanced past main's, IF this slug is the
    //    alphabetically-lowest active ref. Workflow-level fields stay from
    //    main automatically because we start from mainContent and only
    //    overwrite the per-stage cells.
    //  - Tiebreak (alphabetical-slug, defence-in-depth): if multiple slugs
    //    in Bolt Refs would compete for the same cell, the lower
    //    alphabetical slug wins.
    let merged = mainContent;
    const conflictResolution: string[] = [];
    const mainCheckboxes = parseCheckboxes(mainContent);
    const mainStateMap = new Map(mainCheckboxes.map((c) => [c.slug, c.state]));
    const candidateSlugs = [...refsList].sort();
    const winningSlug = candidateSlugs[0];

    for (const wtCb of wtCheckboxes) {
      const mainCbState = mainStateMap.get(wtCb.slug);
      if (!mainCbState) continue;
      if (mainCbState === wtCb.state) continue;

      if (winningSlug === slug) {
        merged = setCheckbox(merged, wtCb.slug, wtCb.state);
        if (refsList.length > 1) {
          conflictResolution.push(`${wtCb.slug}:slug-precedence:${slug}`);
        }
      } else {
        conflictResolution.push(`${wtCb.slug}:deferred-to:${winningSlug}`);
      }
    }

    // Remove slug from Bolt Refs.
    merged = setFieldStrict(merged, "Bolt Refs", removeSlug(currentRefs, slug));

    const conflictResolutionField =
      conflictResolution.length === 0 ? "clean" : conflictResolution.join("; ");
    // Target hash matches the actual post-write content — computed inside the
    // lock against the final `merged` value so doctor can verify by
    // re-hashing the file at observation time.
    const postMergeSha = sha256(merged);

    // Strict audit-first within the locked critical section.
    try {
      appendAuditEntryUnlocked("STATE_MERGED", {
        "Bolt slug": slug,
        "Worktree path": relative(pd, wtPath).replaceAll("\\", "/"),
        "Source state hash": wtSha,
        "Target state hash": postMergeSha,
        "Conflict resolution": conflictResolutionField,
      }, pd, resolvedIntent, space);
    } catch (e) {
      throw new StateAuditUnavailableError(`[slug=${slug}] audit emission failed: ${errorMessage(e)}`);
    }

    writeStateFile(pd, merged, resolvedIntent, space);

    return { postMergeSha, conflictResolutionField };
    }, resolvedIntent, space);
  } catch (e) {
    if (!enteredAuditTransaction) {
      throw new StateAuditUnavailableError(`[slug=${slug}] ${errorMessage(e)}`);
    }
    // An already slug-tagged refusal from inside the locked block passes through;
    // other transaction failures keep the ordinary audited error path.
    if (e instanceof StateCommandError) throw e;
    errorWithSlug(slug, errorMessage(e));
    return; // unreachable
  }
  // Transaction done — clear the lock context (see handleFork).
  lockIntent = undefined;
  lockSpace = undefined;

  writeOut(
    `${JSON.stringify({
      status: "merged",
      slug,
      worktree_path: wtPath,
      source_state_hash: wtSha,
      target_state_hash: result.postMergeSha,
      conflict_resolution: result.conflictResolutionField,
    })}\n`
  );
}

// --- Utility ---

// Refuse the current command. Throws rather than exits so the guard admission
// functions below stay callable in-process by the router; main() catches the
// throw and exits through exitWithError, which writes the ERROR_LOGGED row and
// ends the process; a state command run inside a report's process
// (runStateCommand) writes the same row and returns instead.
function error(msg: string): never {
  throw new StateCommandError(msg);
}

function exitWithError(msg: EmitErrorMessage): never {
  // Honor module-level projectDir (set from --project-dir in main) so test
  // fixtures and explicit overrides propagate to ERROR_LOGGED.
  const pd = resolveProjectDir(projectDir);
  const command = `aidlc-state ${process.argv.slice(2).join(" ")}`.trim();
  // Thread the per-intent lock context fork/merge set before their per-intent
  // withAuditLock. The throw released the lock on its way here, so emitError
  // keys and briefly re-acquires the SAME bucket the transaction used; every
  // sentinel-locked handler leaves these unset and keys the sentinel.
  emitError(pd, "aidlc-state", command, msg, lockIntent, lockSpace);
}
