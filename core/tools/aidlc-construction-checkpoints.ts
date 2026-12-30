/**
 * Integrated Construction checkpoints. This module owns evidence and decisions;
 * the engine owns when to present a checkpoint and which Unit is the skeleton.
 */
import { EXTENDED_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { spawn, spawnSync } from "node:child_process";
import type { Writable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAuditEntryUnlocked } from "./aidlc-audit.ts";
import { personGitNameField } from "./aidlc-git-name.ts";
import { proveMessage, readMessage } from "./aidlc-message-store.ts";
import { askedQuestionFields, QUESTION_ID_FIELD, questionShows } from "./aidlc-questions.ts";
import { aidlcEngineCommand, aidlcToolInvocation, workspaceEngineFile } from "./aidlc-runtime-paths.ts";
import { APPROVAL_GATE_CHOICES } from "./aidlc-reply-reader.ts";
import {
  activeIntentUuid,
  approvedConstructionUnits,
  attemptEventDefinitelyBefore,
  constructionSkeletonOn,
  currentUnitLifecycleMode,
  isTeamUnitOwnership,
  usesStageLevelPerUnitArtifacts,
  waveEligible,
  auditBlockField,
  authorizedVerificationCommand,
  markPersonLinesHeard,
  addPendingPersonLines,
  verificationCommandRecovery,
  type VerificationCommand,
  claimAttemptFields,
  completionCarriesVerifiedReview,
  reviewCompletionDidNotFinish,
  reviewCompletionDictated,
  reviewCompletionEdited,
  reviewCompletionWithoutReviewer,
  reviewRecordNotHere,
  effectivePlanAction,
  eventMatchesClaimAttempt,
  filterProducesByKind,
  findStageBySlug,
  freshReviewReceipts,
  getField,
  governedGuardPolicy,
  guardPolicyAcceptsChanges,
  hasUnsafeSingleLineCharacter,
  consumeProtectedQuestion,
  withdrawProtectedQuestions,
  changeRequestWords,
  personsWordsText,
  protectedResponseFields,
  readProtectedResponse,
  requireProtectedResponse,
  protectedTargetDigest,
  gateWordsSinceUnitReview,
  protectedReplyFloor,
  isoTimestamp,
  markProtectedQuestionReplied,
  mintProtectedQuestion,
  PROTECTED_RESPONSE_REPLIES_MAX,
  PROTECTED_RESPONSE_WORDS_MAX_CHARS,
  writeProtectedResponse,
  isAutonomousMode,
  constructionCheckpointsApply,
  isNonAnswer,
  latestMainWorkflowStageRunFloorForProject,
  leftOutLine,
  reviewCheckOffer,
  loadStageGraph,
  maximalAttemptEvents,
  personMayApproveOverUnfinishedReview,
  parseCheckboxes,
  readAtomicReplacedFileNoFollowOrThrow,
  readAuditShardEvents,
  readRegularFileNoFollowOrThrow,
  readStateFile,
  readUnitSourceManifest,
  recordAcceptedChanges,
  recordDir,
  recordFileTargetOrThrow,
  renderChangedPaths,
  renderReviewRequestCommand,
  resolveBoltDag,
  resolveGuardPolicy,
  resolveReviewClass,
  resolveWorkflowSelection,
  restrictSourceListing,
  reviewArtifactFingerprint,
  reviewAttemptAccounting,
  reviewAttemptEventMatchesCurrentClaim,
  reviewAttemptWindow,
  reviewRequestBindingFromBlock,
  setField,
  sourceClaimCovers,
  stateFilePath,
  sortAttemptEvents,
  sourceListingChangedPaths,
  stageJumpReaches,
  toPosix,
  unitLifecycleSnapshot,
  unitMajorConstructionStageSlugs,
  unitSkippedUnits,
  unitSourceFingerprint,
  validateUnitName,
  withAuditLock,
  workspaceSourceState,
  writeRecordFileNoFollow,
  type AcceptedChange,
  type AuditShardEvent,
  type BoltDagResolution,
  type FreshReviewReceipts,
  type ReadUnitSourceManifestOptions,
  type SourceClaimModel,
  type UnitLifecycleSnapshot,
  type WorkspaceSourceListing,
  type WorkspaceSourceState,
  currentFingerprintForm,
  rawFingerprintForm,
  committedTextSha256,
} from "./aidlc-lib.ts";
import { unheardBroughtFilesLine } from "./aidlc-brought-files.ts";
import { listingUnderBoundary } from "./aidlc-source-output-tree.ts";
import { leftOutInTheirWords, unitSourceStands } from "./aidlc-swarm-source.ts";
import { unitsBuiltHereGateOpen } from "./aidlc-unit-teams.ts";
import type { ApprovalDecider } from "./aidlc-review-brief.ts";


export type ConstructionCheckpointKind = "unit" | "skeleton";

// The fields an approval row records for the open review findings of the
// stages and Units it covers, from the review ledger's one writer. The caller
// hands it in: aidlc-review-brief.ts imports this module.
export type ApprovalFindingDispositions = (
  stages: readonly string[],
  units: readonly string[],
  decider: ApprovalDecider,
) => Record<string, string>;

// The fields a Request Changes row records for the review findings the person
// rejected or reopened, from the same writer.
export type RejectedFindingDispositions = (
  stages: readonly string[],
  units: readonly string[],
) => Record<string, string>;

export function constructionCheckpointKind(
  stateContent: string,
  unit: string,
  allUnits: readonly string[],
): ConstructionCheckpointKind {
  return constructionSkeletonOn(stateContent) && unit === allUnits[0] ? "skeleton" : "unit";
}

export interface ConstructionCheckpointProof {
  version: 4;
  id: string;
  kind: ConstructionCheckpointKind;
  unit: string;
  fingerprint: string;
  command_sha256: string;
  command_label: string;
  started_at: string;
  finished_at: string | null;
  exit_code: number | null;
  signal: string | null;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_sha256: string;
  stderr_sha256: string;
  stdout_tail: string;
  stderr_tail: string;
  error: string | null;
  evidence_unchanged: boolean;
  verified: boolean;
}

export interface ConstructionCheckpoint {
  kind: ConstructionCheckpointKind;
  unit: string;
  stages: string[];
  fingerprint: string;
  verified: boolean;
  approved: boolean;
  human_required: boolean;
  enabled: boolean;
  ready: boolean;
  errors: string[];
  run_floor: string;
  run_floors: Record<string, string>;
  proof_path: string;
  /** The proof file, or on a checkout with none the committed verification
   *  row that stands in for it (no output recorded). */
  verification: ConstructionCheckpointProof | null;
  verification_command: string | null;
  command_authorized: boolean;
  /** Only the Unit's reviewed code or documents changed since its review: the
   *  one review request that re-checks them, run before verifying again. With
   *  `unfinished`, the Unit's own review has not finished instead: asked for
   *  with no verdict yet, or NOT-READY with a pass left (repaired first). With
   *  `first`, it was never asked for in this run of the Unit's work (a jump
   *  back or a reopen starts a new one): this is that run's first request. */
  rereview: {
    stage: string; reviewer: string; iteration: number; command: string;
    unfinished?: "no-verdict" | "not-ready"; first?: true;
  } | null;
  /** The current review is that re-check, of the Unit's code or documents.
   *  `approved_before` says the person had approved this Unit before then. */
  rechecked: {
    verdict: string; approved_before: boolean; changed: "code" | "documents";
    /** The person chose Redo for this approved Unit's work, so it is asked about as new work. */
    redone?: true;
  } | null;
  /** The stages whose review did not finish. With `approved_in_words`, the
   *  person's "approve it as it is" let this Unit go on without them, and is
   *  its approval: nothing more is asked. Otherwise (a review that ended in
   *  the NOT-READY fallback) `question` is the one approval question. */
  review_not_finished?: { stages: string[]; question?: string; approved_in_words?: true };
  /** The person's "approve it as it is" went over the Unit's check that did not pass: their words are its approval. */
  check_not_passed?: { approved_in_words: true };
  /** With `check_not_passed`, until the approval is recorded: the approve step their words already took. */
  next_step?: string;
  /** The stages whose fresh review records a review file edited after the
   *  reviewer finished (strict; relaxed and off said it with the verdict). The
   *  checkpoint says so in one line before the person is asked. */
  review_edited?: { stages: string[] };
  /** The stages whose fresh review records the verdict its dispatch dictated
   *  (strict; relaxed and off said it with the verdict). The checkpoint says so
   *  in one line before the person is asked. */
  review_dictated?: { stages: string[] };
  /** The stages whose fresh review records that no reviewer had finished when
   *  its verdict was recorded (strict; relaxed and off said it with the
   *  verdict). The checkpoint says so in one line before the person is asked. */
  review_no_reviewer?: { stages: string[] };
  /** From verify: the one line for each change to this Unit's reviewed work
   *  its Guard Policy accepted, said before the person is asked. From ask: the
   *  line naming the review points a plain Approve leaves open. */
  change_notices?: string[];
  /** The person was asked to approve this Unit since its last checkpoint
   *  decision, so its learnings question, asked first, is behind them. */
  asked?: true;
  /** From ask: what the person left out of this Unit's build, said once just
   *  before the question. */
  left_out?: string;
  /** From ask: the files the person brought that this build changed or
   *  deleted, with the way back, said once just before the question. */
  changed_files?: string;
  /** From ask: the one check offered when a stage's review passes are spent
   *  and its reviewed work changed after the last review, said with
   *  `left_out` just before the question. */
  check_offer?: string;
  /** From ask: what the person typed in this chat while the Unit's review ran,
   *  before the question was asked, kept as its reply. The conductor reads it:
   *  an answer is recorded with no question shown; anything else leaves the
   *  question to show. */
  earlier_reply?: string;
}

const PROOF_DIR = ".aidlc-construction-checkpoints";
// A verification row's "Check Not Passed": the person approved the Unit as it is over its check.
const CHECK_NOT_PASSED = "approved in words";
const CHECK_TIMEOUT_MS = EXTENDED_SUBPROCESS_TIMEOUT_MS;

/** A finite execution budget; Node timers cannot represent larger values. */
export function verificationTimeoutMs(value: number = CHECK_TIMEOUT_MS): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error("--timeout-ms must be an integer between 1 and 2147483647 milliseconds.");
  }
  return value;
}

interface VerificationProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
}

// Own one newly-created process group, never discover processes by their name.
// Retire it before reading outputs or taking the post-check evidence snapshot.
async function runVerificationProcess(
  command: string, args: string[], cwd: string, outFd: number, errFd: number, timeoutMs: number,
): Promise<VerificationProcessResult> {
  // A watcher in the check's own group reads a private pipe from the verifier.
  // SIGKILL cannot be caught: EOF on that pipe retires the group even when the
  // verifier disappears. A normal shell exit disarms it; no PID polling/reuse.
  let retiring = false;
  const watched = process.platform !== "win32";
  // Ignore forwarded stops before forking, so the watcher inherits protection;
  // restore the shell's defaults before executing the person's command.
  const watcher = [
    'aidlc_group=$$; trap "" INT TERM HUP;',
    '(if ! read -r aidlc_done <&3; then kill -s KILL -- "-$aidlc_group"; fi) >/dev/null 2>&1 &',
    'trap - INT TERM HUP; exec "$@" 3<&-',
  ].join(" ");
  const child = spawn(watched ? "/bin/sh" : command, watched ? ["-c", watcher, "aidlc-check", command, ...args] : args, {
    cwd, detached: watched, stdio: watched ? ["ignore", outFd, errFd, "pipe"] : ["ignore", outFd, errFd],
    windowsHide: true, windowsVerbatimArguments: process.platform === "win32",
  });
  const control = watched ? child.stdio[3] as Writable | null : null;
  if (watched) {
    // The group can close the pipe while we are retiring it.
    control?.on("error", () => {});
    child.on("exit", () => { if (!retiring) control?.end("done\n"); });
  }
  let error: Error | null = null;
  let timedOut = false;
  let interrupted: NodeJS.Signals | null = null;
  let closed = false;
  let cleanup: Promise<string | null> = Promise.resolve(null);
  const completed = new Promise<VerificationProcessResult>((resolve) => {
    child.on("error", (failure) => { error = failure; });
    child.on("close", (status, signal) => {
      closed = true;
      resolve({ status, signal, error });
    });
  });
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let stalled!: (result: VerificationProcessResult) => void;
  const retirementLimit = new Promise<VerificationProcessResult>((resolve) => { stalled = resolve; });
  const retire = (signal: NodeJS.Signals) => {
    if (retiring || closed || child.pid === undefined) return;
    retiring = true;
    watchdog = setTimeout(() => stalled({ status: null, signal: null,
      error: new Error("verification process did not close") }), 4_000);
    const pid = child.pid;
    cleanup = (async () => {
      if (process.platform === "win32") {
        // Keep the root alive until taskkill has enumerated its owned tree.
        return await new Promise<string | null>((resolve) => {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          const ceiling = setTimeout(() => { killer.kill(); child.kill("SIGKILL"); resolve("taskkill did not finish"); }, 2_000);
          killer.on("error", (failure) => { clearTimeout(ceiling); child.kill("SIGKILL"); resolve(failure.message); });
          killer.on("close", (code) => { clearTimeout(ceiling); if (code !== 0) child.kill("SIGKILL"); resolve(code === 0 ? null : `taskkill exited ${code}`); });
        });
      }
      try { process.kill(-pid, signal); }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "ESRCH") {
          child.kill("SIGKILL");
          return String(failure);
        }
      }
      const started = Date.now();
      const deadline = started + 2_000;
      let forced = signal === "SIGKILL";
      do {
        try { process.kill(-pid, 0); }
        catch (failure) {
          return (failure as NodeJS.ErrnoException).code === "ESRCH" ? null : String(failure);
        }
        // Forward the person's stop first, then retire children that ignore it.
        if (!forced && Date.now() - started >= 250) {
          try { process.kill(-pid, "SIGKILL"); }
          catch (failure) {
            return (failure as NodeJS.ErrnoException).code === "ESRCH" ? null : String(failure);
          }
          forced = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      return "the owned process group still exists";
    })().catch((failure: unknown) => String(failure));
  };
  const stopSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = stopSignals.map((signal) => ({ signal, listener: () => {
    interrupted ??= signal;
    retire(signal);
  } }));
  if (process.platform !== "win32") {
    for (const { signal, listener } of handlers) process.on(signal, listener);
  }
  const timer = setTimeout(() => {
    if (retiring || closed) return;
    timedOut = true;
    retire("SIGKILL");
  }, timeoutMs);
  // Both a timeout and a person's stop wait for the same bounded retirement.
  try {
    const result = await Promise.race([completed, retirementLimit]);
    if (!closed) child.unref();
    if (!timedOut && interrupted === null) return result;
    const incomplete = await cleanup;
    const reason = interrupted !== null
      ? `Verification command interrupted by ${interrupted}.`
      : `Verification command timed out after ${timeoutMs} ms.`;
    return {
      ...result,
      error: new Error(reason +
        (incomplete || !closed ? ` Process cleanup incomplete: ${incomplete ?? "the shell did not close"}.` : " Owned process cleanup completed.")),
    };
  } finally {
    clearTimeout(timer);
    if (watchdog !== undefined) clearTimeout(watchdog);
    for (const { signal, listener } of handlers) process.removeListener(signal, listener);
    control?.destroy();
  }
}

const CHECK_OUTPUT_TAIL_BYTES = 2048;
const EMPTY_OUTPUT_SHA256 = createHash("sha256").update("").digest("hex");

export function checkpointPolicyEnabled(stateContent: string): boolean {
  return constructionCheckpointsApply(stateContent);
}

// Whether a per-Unit stage's steps need a lifecycle receipt to count as done:
// with Construction Checkpoints on, or once any Unit recorded one at the stage
// (`inUse`). Otherwise a step's documents settle it. The walk (unitLedgerFor)
// and a team Unit's gate (verifyTeamUnitGateEvidence) both read it here.
export function unitReceiptsRequired(stateContent: string | null, inUse: boolean): boolean {
  return inUse || (stateContent !== null && checkpointPolicyEnabled(stateContent));
}

// The walking skeleton's first Unit while the walk takes it through its stages
// alone (checkpoints on, solo work, the skeleton on, Units with their own
// documents, the first DAG Unit not yet approved): its stages are walked one
// after another whatever the iteration, so no wave owns it. Null otherwise.
// The route (emitForSlug) and the steps that name a Unit's missing records
// (waveSettlesUnit) read it here. Given another Unit, it answers before it
// reads any checkpoint evidence.
export function skeletonUnitWalkedAlone(
  projectDir: string,
  stateContent: string,
  scope: string,
  options: { unit?: string; evidence?: ConstructionEvidence } = {},
): string | null {
  if (!checkpointPolicyEnabled(stateContent) || isTeamUnitOwnership(stateContent)) return null;
  if (!constructionSkeletonOn(stateContent) || usesStageLevelPerUnitArtifacts(scope, stateContent)) return null;
  const dag = options.evidence?.dag ?? resolveBoltDag(projectDir);
  if (dag.state !== "ok" || dag.units.length === 0) return null;
  const first = dag.batches.flat()[0];
  if (first === undefined || (options.unit !== undefined && options.unit !== first)) return null;
  return approvedConstructionUnits(projectDir, stateContent, options.evidence).has(first) ? null : first;
}

// Whether a wave settles this Unit of this stage, so no serial step is named
// for it: the stage can run as a wave on a stage-by-stage walk, and either the
// stage holds wave receipts (a wave or mixed ledger, left to the wave's own way)
// or none of its Units has a record yet and this is not the skeleton's Unit the
// walk takes alone. A Unit walked one by one (a serial ledger: an open Unit is
// one) is not a wave's. The verdict's step (reviewVerdictStep) and the step
// that names a Unit's missing receipts (unitReceiptOnlyStep) both read it here.
export function waveSettlesUnit(
  projectDir: string,
  stateContent: string,
  node: Parameters<typeof waveEligible>[0],
  unit: string,
  scope: string,
  known: { mode?: ReturnType<typeof currentUnitLifecycleMode>; evidence?: ConstructionEvidence } = {},
): boolean {
  if (!waveEligible(node) || getField(stateContent, "Construction Iteration")?.trim() === "unit-major") return false;
  const mode = known.mode ?? currentUnitLifecycleMode(projectDir, node.slug);
  if (mode === "wave" || mode === "mixed") return true;
  if (mode !== "none") return false;
  return skeletonUnitWalkedAlone(projectDir, stateContent, scope, { unit, evidence: known.evidence }) === null;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

// The record folder in a checkpoint fingerprint, as a path from the project
// with forward slashes, so an approval made on one OS counts on another. Windows
// wrote it with backslashes before, and an approval it recorded so still counts.
export function checkpointRecordForms(projectDir: string, root: string): [string, string] {
  const record = toPosix(relative(projectDir, root));
  return [record, record.replaceAll("/", "\\")];
}

function checkpointName(kind: ConstructionCheckpointKind): string {
  return kind === "skeleton" ? "walking-skeleton" : "construction-unit";
}

function proofRelativePath(unit: string, kind: ConstructionCheckpointKind): string {
  return `${PROOF_DIR}/${unit}/${kind}.json`;
}

// The person's "Continue automatically": the state says autonomous and their
// latest grant on record (WORKFLOW_STARTED or AUTONOMY_MODE_SET, one frontier
// row) set it. A checkpoint the agent approves under it needs no person.
export function autonomyGranted(stateContent: string | null, grant: AuditShardEvent | null | undefined): boolean {
  return isAutonomousMode(stateContent) && grant?.event === "AUTONOMY_MODE_SET" &&
    auditBlockField(grant.block, "Mode") === "autonomous";
}

// The same grant read from the record (the main workflow's rows; an isolated
// run's own rows are not the person's grant).
export function autonomyGrantedOnRecord(
  projectDir: string,
  stateContent: string | null,
  intent?: string,
  space?: string,
): boolean {
  if (!isAutonomousMode(stateContent)) return false;
  const frontier = maximalAttemptEvents(readAuditShardEvents(projectDir, intent, space).filter((row) =>
    (row.event === "AUTONOMY_MODE_SET" || row.event === "WORKFLOW_STARTED") &&
    !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:")));
  return autonomyGranted(stateContent, frontier.length === 1 ? frontier[0] : null);
}

function onlyLatest(rows: readonly AuditShardEvent[]): AuditShardEvent | null {
  const frontier = maximalAttemptEvents(rows);
  return frontier.length === 1 ? frontier[0] : null;
}

// A Redo answer names its Unit, or (recorded by `state reuse-artifact`) lists
// only that Unit's own documents: by record path (`construction/<unit>/...`)
// or by the path from the project, which the stage directive names.
function reuseIsForUnit(row: AuditShardEvent, unit: string): boolean {
  const named = auditBlockField(row.block, "Unit");
  if (named !== null) return named === unit;
  const artifacts = (auditBlockField(row.block, "Artifacts") ?? "").split(",")
    .map((path) => path.trim().replaceAll("\\", "/")).filter((path) => path.length > 0);
  return artifacts.length > 0 && artifacts.every((path) =>
    /(?:^|\/)construction\/([^/]+)\//.exec(path)?.[1] === unit);
}

function stagesInRow(row: AuditShardEvent): string[] {
  return (
    auditBlockField(row.block, "Gate Stages") ??
    auditBlockField(row.block, "Stages") ??
    auditBlockField(row.block, "Stage") ??
    ""
  ).split(",").map((stage) => stage.trim());
}

function readRows(projectDir: string): AuditShardEvent[] {
  const unreadable: string[] = [];
  const rows = readAuditShardEvents(projectDir, undefined, undefined, unreadable);
  if (unreadable.length) throw new Error("Construction checkpoint audit evidence is unreadable.");
  return rows;
}

/** Read-only evidence owned by one routing pass, never shared across mutations. */
export interface ConstructionEvidence {
  state: string;
  root: string;
  intent: string;
  dag: BoltDagResolution;
  rows: AuditShardEvent[];
  allRows: AuditShardEvent[];
  verificationCommand: VerificationCommand | null;
  // The command approved on the record but not in this copy: the step names it to ask about here.
  approvedElsewhere: VerificationCommand | null;
  source: WorkspaceSourceState | null;
  listing: WorkspaceSourceListing | null;
  scope: string;
  stages: string[];
  workflow: AuditShardEvent | null;
  grant: AuditShardEvent | null;
  evidenceState: string;
  lifecycle: Map<string, UnitLifecycleSnapshot>;
  receipts: Map<string, FreshReviewReceipts>;
  approvedUnits?: Set<string>;
}

export function loadConstructionEvidence(projectDir: string, stateContent?: string): ConstructionEvidence {
  const root = recordDir(projectDir);
  const intent = activeIntentUuid(projectDir);
  if (!root || !intent) throw new Error("Construction checkpoint requires an active intent record.");
  const state = stateContent ?? readStateFile(projectDir);
  const allRows = readRows(projectDir);
  const rows = sortAttemptEvents(allRows.filter(
    (row) => !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:"),
  ));
  const scope = getField(state, "Scope") ?? "";
  const source = workspaceSourceState(projectDir);
  // A skeleton has unit-major evidence windows even under a stage-major cursor.
  const evidenceState = setField(state, "Construction Iteration", "unit-major");
  const verificationCommand = authorizedVerificationCommand(projectDir, state, rows);
  return {
    state, root, intent, allRows, rows, scope, source, listing: source?.listing ?? null,
    dag: resolveBoltDag(projectDir),
    verificationCommand,
    approvedElsewhere: verificationCommand === null
      ? authorizedVerificationCommand(projectDir, state, rows, "elsewhere") : null,
    stages: checkpointStageSlugs(projectDir, scope, state, evidenceState, rows),
    workflow: onlyLatest(rows.filter((row) => row.event === "WORKFLOW_STARTED")),
    grant: onlyLatest(rows.filter((row) => row.event === "AUTONOMY_MODE_SET" || row.event === "WORKFLOW_STARTED")),
    evidenceState,
    lifecycle: new Map(), receipts: new Map(),
  };
}

// A Unit checkpoint's stage identity (its recorded Stages, per-stage floors,
// and fingerprint rows). The walk drops a stage once it is [S], but a stage
// that went [S] because its last owing Unit skipped it (every Unit skipped or
// kind-vacuous, each skip a current UNIT_SKIPPED receipt) stays in the list.
// Every Unit adds the same row for it before and after that final skip (none
// when the Unit skipped it, not-applicable when its kind prunes it), so a
// checkpoint approved before the final skip stays approved after it. A stage
// skipped any other way (composition, a jump, a stage-wide skip) has no current
// UNIT_SKIPPED receipt and is left out exactly as before.
function checkpointStageSlugs(
  projectDir: string,
  scope: string,
  state: string,
  evidenceState: string,
  rows: readonly AuditShardEvent[],
): string[] {
  const active = new Set(unitMajorConstructionStageSlugs(scope, state, true));
  const checkboxes = new Map(parseCheckboxes(state).map((entry) => [entry.slug, entry.state]));
  return loadStageGraph()
    .filter((stage) =>
      active.has(stage.slug) || (
        stage.phase === "construction" &&
        stage.for_each === "unit-of-work" &&
        checkboxes.get(stage.slug) === "skipped" &&
        effectivePlanAction(stage.slug, scope, state) === "EXECUTE" &&
        unitSkippedUnits(projectDir, stage.slug, rows, evidenceState).size > 0
      )
    )
    .map((stage) => stage.slug);
}

function readProof(root: string, path: string): ConstructionCheckpointProof | null {
  try {
    const bytes = readRegularFileNoFollowOrThrow(
      recordFileTargetOrThrow(root, path),
      "Construction checkpoint proof",
    );
    const proof = JSON.parse(bytes.toString("utf-8")) as ConstructionCheckpointProof;
    if (
      proof === null || typeof proof !== "object" ||
      proof.version !== 4 || typeof proof.id !== "string" ||
      typeof proof.fingerprint !== "string" ||
      typeof proof.command_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(proof.command_sha256) ||
      typeof proof.command_label !== "string" || !proof.command_label.trim() ||
      proof.command_label.length > 1024 || hasUnsafeSingleLineCharacter(proof.command_label) ||
      /[\x80-\x9f\p{Cf}\p{Zl}\p{Zp}\u00a0]/u.test(proof.command_label) ||
      typeof proof.started_at !== "string" ||
      !Number.isSafeInteger(proof.stdout_bytes) || proof.stdout_bytes < 0 ||
      !Number.isSafeInteger(proof.stderr_bytes) || proof.stderr_bytes < 0 ||
      typeof proof.stdout_tail !== "string" || proof.stdout_tail.length > CHECK_OUTPUT_TAIL_BYTES ||
      typeof proof.stderr_tail !== "string" || proof.stderr_tail.length > CHECK_OUTPUT_TAIL_BYTES ||
      typeof proof.stdout_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(proof.stdout_sha256) ||
      typeof proof.stderr_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(proof.stderr_sha256)
    ) return null;
    return proof;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

// Whether this checkout has no proof file for the Unit at all: the proof
// folder is not committed, so a fresh clone or another machine has none.
// Anything at the path (a file, a link, a folder) is a proof that must read.
function proofFileAbsent(root: string, path: string): boolean {
  try {
    lstatSync(recordFileTargetOrThrow(root, path));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// This copy's own list of the check commands the person approved in it: one
// SHA-256 per line, in the engine folder, whose own ignore file keeps it out of
// every commit. keepCommandApprovedHere is its one writer, at the person's
// Approve; commandApprovedHere its one reader, for authorizedVerificationCommand.
const APPROVED_CHECK_COMMANDS_FILE = "approved-check-commands";

function approvedListRel(projectDir: string): string {
  return relative(projectDir, workspaceEngineFile(projectDir, APPROVED_CHECK_COMMANDS_FILE));
}

// The hashes on the list; null while this copy has none. A list that does not
// read approves nothing.
function approvedHashes(projectDir: string): Set<string> | null {
  let text: string;
  try {
    const path = recordFileTargetOrThrow(projectDir, approvedListRel(projectDir));
    // The reader waits out the moment the one writer swaps the list in, and so also waits on a list never
    // written: a copy with none is told at once.
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
    text = readAtomicReplacedFileNoFollowOrThrow(path, "approved check commands").toString("utf-8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : new Set();
  }
  return new Set(text.split("\n").map((line) => line.trim()).filter((line) => /^[a-f0-9]{64}$/.test(line)));
}

// The commands the active piece of work's Unit checks ran in this copy: verify
// writes a proof only once the command's approval holds, and the proof folder
// is ignored too. A copy from a release before the list has only these.
function provenHashes(projectDir: string): Set<string> {
  const hashes = new Set<string>();
  const root = recordDir(projectDir);
  let units: string[];
  try {
    units = root ? readdirSync(join(root, PROOF_DIR)) : [];
  } catch {
    return hashes;
  }
  for (const unit of units) {
    for (const kind of ["unit", "skeleton"] as const) {
      try {
        const sha256 = readProof(root!, proofRelativePath(unit, kind))?.command_sha256;
        if (sha256) hashes.add(sha256);
      } catch {
        // A proof that does not read stands for nothing.
      }
    }
  }
  return hashes;
}

/** Whether the person approved the check command `sha256` in this copy of the project. */
export function commandApprovedHere(projectDir: string, sha256: string): boolean {
  return (approvedHashes(projectDir) ?? provenHashes(projectDir)).has(sha256);
}

/**
 * Keep the person's Approve of the check command `sha256` in this copy, before
 * its receipt is written: a list that cannot be written then leaves no receipt,
 * and the question and their reply stand for the same answer. A list started
 * here takes the commands the active piece of work's Unit checks already ran.
 */
export function keepCommandApprovedHere(projectDir: string, sha256: string): void {
  const hashes = approvedHashes(projectDir) ?? provenHashes(projectDir);
  hashes.add(sha256);
  writeRecordFileNoFollow(projectDir, approvedListRel(projectDir), `${[...hashes].sort().join("\n")}\n`);
}

type CommittedCheckpointProof = Pick<ConstructionCheckpointProof, "id" | "kind" | "unit" | "fingerprint" |
  "command_sha256" | "verified" | "evidence_unchanged" | "exit_code" | "signal" | "error" | "finished_at">;

// That record, read the way the proof file is: the row is written with the
// proof, and Verified true means the check passed with the Unit's evidence
// unchanged.
function proofFromVerificationRow(
  block: string, kind: ConstructionCheckpointKind, unit: string,
): CommittedCheckpointProof | null {
  const id = auditBlockField(block, "Verification Id");
  const fingerprint = auditBlockField(block, "Fingerprint");
  const commandSha256 = auditBlockField(block, "Command SHA-256");
  const verified = auditBlockField(block, "Verified") === "true";
  // A check the person approved the Unit over ran to its end on these files too.
  const ran = verified || auditBlockField(block, "Check Not Passed") === CHECK_NOT_PASSED;
  if (!id || !fingerprint || !commandSha256 || !/^[a-f0-9]{64}$/.test(commandSha256)) return null;
  return {
    id, kind, unit, fingerprint, command_sha256: commandSha256, verified, evidence_unchanged: ran,
    exit_code: auditBlockField(block, "Exit Code") === "0" ? 0 : null, signal: null, error: null,
    finished_at: ran ? "recorded" : null,
  };
}

interface Snapshot {
  result: ConstructionCheckpoint;
  root: string;
  rows: AuditShardEvent[];
  state: string;
  verificationCommand: VerificationCommand | null;
  accepted: AcceptedChange[];
  /** Each stage's evidence as an approval of the Unit records it. */
  approvedEvidence: string;
  /** This work's Guard Policy lets the person approve the Unit over the
   *  unfinished review `rereview` names. */
  overAllowed: boolean;
  /** The stages whose unfinished review the person let the Unit go on
   *  without, which its verification records. */
  waivedStages: string[];
  /** The message the person said to go on without the review in, as the latest verification recorded it. */
  waiverMessage: string | null;
  /** The Unit's latest check ran on its files as they are, with the current command, and did not pass, and no word lifts it. */
  failedCheck: boolean;
  /** Each source stage's files as an approval of the Unit holds them, however many, with the claim that reads
   *  them as the Unit's whole listing when one does: a path it covers that they lack is one the Unit deleted. */
  approvedFiles: Map<string, { files: WorkspaceSourceListing; claim?: SourceClaimModel }>;
  /** The source stages no review checks again, so the approval itself holds their files. */
  unreviewed: string[];
}

interface ApprovedStageEvidence {
  artifact: string;
  source: string | null;
  /** The Unit's own claimed paths and their entries, kept when there are few. */
  files: WorkspaceSourceListing | null;
  /** The stage's run floor the approval recorded. */
  floor: string | null;
}

const APPROVED_FILES_CAP = 50;

// Recorded approved work in its current form: a value recorded over raw line
// endings of documents read here reads as their current fingerprint.
function inCurrentForm(evidence: ApprovedStageEvidence | undefined): ApprovedStageEvidence | undefined {
  return evidence && {
    ...evidence,
    artifact: currentFingerprintForm(evidence.artifact) ?? evidence.artifact,
    source: currentFingerprintForm(evidence.source),
  };
}

// "Approved Evidence" on a GATE_APPROVED row: one JSON line from stage slug to
// [artifact fingerprint, source fingerprint or null] plus, for a stage with
// source and at most APPROVED_FILES_CAP claimed paths, an object of those path
// keys and their listing entries. Null when the row has none or it is unreadable.
function readApprovedEvidence(block: string, field = "Approved Evidence"): Map<string, ApprovedStageEvidence> | null {
  const value = auditBlockField(block, field);
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    const floors = JSON.parse(auditBlockField(block, "Run floors") ?? "{}") as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const floorOf = (slug: string): string | null => {
      const floor = floors !== null && typeof floors === "object" ? (floors as Record<string, unknown>)[slug] : null;
      return typeof floor === "string" ? floor : null;
    };
    const recorded = new Map<string, ApprovedStageEvidence>();
    for (const [slug, entry] of Object.entries(parsed)) {
      if (!Array.isArray(entry) || (entry.length !== 2 && entry.length !== 3) || typeof entry[0] !== "string" ||
        (entry[1] !== null && typeof entry[1] !== "string")) return null;
      let files: WorkspaceSourceListing | null = null;
      if (entry.length === 3) {
        if (entry[2] === null || typeof entry[2] !== "object" || Array.isArray(entry[2])) return null;
        files = new Map();
        for (const [key, oid] of Object.entries(entry[2] as Record<string, unknown>)) {
          if (typeof oid !== "string") return null;
          files.set(key, oid);
        }
      }
      recorded.set(slug, { artifact: entry[0], source: entry[1], files, floor: floorOf(slug) });
    }
    return recorded;
  } catch {
    return null;
  }
}

// What the person was asked about or approved for a Unit stays theirs when they
// change scope after it: the new plan's steps, review cap or walking skeleton
// never ask about the same finished work again. Both rules below hold while
// nothing has reopened the Unit since (no jump, no start, pause or skip of the
// Unit, no rejection) and each step the plan still runs for it holds the work
// recorded on that row (`current`, from slug to [artifact, source, ...]).
function workKeptOverScopeChange(
  rows: readonly AuditShardEvent[],
  since: AuditShardEvent,
  recordedRow: AuditShardEvent,
  unit: string,
  stages: readonly string[],
  current: Record<string, readonly unknown[]>,
  floors: Record<string, string>,
): boolean {
  const after = rows.filter((row) => attemptEventDefinitelyBefore(since, row));
  if (!after.some((row) => row.event === "SCOPE_CHANGED")) return false;
  if (after.some((row) => row.event === "STAGE_JUMPED" || (
    ["UNIT_STARTED", "UNIT_RESUMED", "UNIT_PAUSED", "UNIT_SKIPPED", "GATE_REJECTED"].includes(row.event) &&
    auditBlockField(row.block, "Unit") === unit
  ))) return false;
  const recorded = readApprovedEvidence(recordedRow.block,
    recordedRow.event === "DECISION_RECORDED" ? "Asked Evidence" : "Approved Evidence");
  // A step the Unit owes nothing (skipped for it, or not for its kind) holds no work.
  const owed = stages.filter((slug) => current[slug] !== undefined);
  return recorded !== null && owed.length > 0 && owed.every((slug) => {
    const then = inCurrentForm(recorded.get(slug));
    return then !== undefined && then.floor === floors[slug] &&
      current[slug][0] === then.artifact && current[slug][1] === then.source;
  });
}

const isCheckpointGate = (row: AuditShardEvent, unit: string): boolean =>
  (row.event === "GATE_APPROVED" || row.event === "GATE_REJECTED") &&
  auditBlockField(row.block, "Unit") === unit &&
  auditBlockField(row.block, "Gate Scope") === "unit-end" &&
  ["construction-unit", "walking-skeleton"].includes(auditBlockField(row.block, "Checkpoint") ?? "");

const isCheckpointAsk = (row: AuditShardEvent, unit: string): boolean =>
  row.event === "DECISION_RECORDED" && auditBlockField(row.block, "Checkpoint") === "Construction Unit Approval" &&
  auditBlockField(row.block, "Unit") === unit;

// A Unit approved at its checkpoint before a scope change stays approved.
function approvalKeptOverScopeChange(
  rows: readonly AuditShardEvent[],
  workflow: AuditShardEvent | null,
  unit: string,
  stages: readonly string[],
  current: Record<string, readonly unknown[]>,
  floors: Record<string, string>,
): boolean {
  const last = onlyLatest(rows.filter((row) => isCheckpointGate(row, unit)));
  if (last?.event !== "GATE_APPROVED" || (workflow !== null && !attemptEventDefinitelyBefore(workflow, last))) return false;
  if (auditBlockField(last.block, "User Input") !== "Approve" && auditBlockField(last.block, "Autonomous") !== "true") return false;
  return workKeptOverScopeChange(rows, last, last, unit, stages, current, floors);
}

// A Unit's checkpoint keeps the fingerprint the person was asked about (or
// approved) before a scope change, so its verification and an open question
// still stand: the person answers the question they were shown, once.
function fingerprintKeptOverScopeChange(
  rows: readonly AuditShardEvent[],
  workflow: AuditShardEvent | null,
  unit: string,
  kind: ConstructionCheckpointKind,
  fresh: string,
  stages: readonly string[],
  current: Record<string, readonly unknown[]>,
  floors: Record<string, string>,
): string | null {
  const last = onlyLatest(rows.filter((row) => isCheckpointAsk(row, unit) || isCheckpointGate(row, unit)));
  if (last === null || last.event === "GATE_REJECTED") return null;
  if (workflow !== null && !attemptEventDefinitelyBefore(workflow, last)) return null;
  // Kept only for the same kind of checkpoint: its proof and question are that kind's.
  const lastKind = last.event === "DECISION_RECORDED" ? auditBlockField(last.block, "Kind")
    : auditBlockField(last.block, "Checkpoint") === "walking-skeleton" ? "skeleton" : "unit";
  if (lastKind !== kind) return null;
  const kept = auditBlockField(last.block, "Fingerprint");
  if (kept === null || kept === fresh) return null;
  // The row that first carried that fingerprint: the scope change came after it.
  const first = rows.find((row) => (isCheckpointAsk(row, unit) || isCheckpointGate(row, unit)) &&
    auditBlockField(row.block, "Fingerprint") === kept &&
    (workflow === null || attemptEventDefinitelyBefore(workflow, row)));
  if (first === undefined) return null;
  return workKeptOverScopeChange(rows, first, last, unit, stages, current, floors) ? kept : null;
}

// The claim a kept listing was read under, when the listing is the approved
// one: it reproduces the approved source fingerprint under the Unit's manifest.
function approvedListingClaim(
  recorded: ApprovedStageEvidence,
  claimed: { model: SourceClaimModel; sha256: string } | null,
): SourceClaimModel | null {
  return recorded.files !== null && claimed !== null &&
    unitSourceFingerprint(recorded.files, claimed.model, claimed.sha256) === recorded.source ? claimed.model : null;
}

// The one change an approved Unit's work made to a stage no review re-checks.
// Its files are named only from a kept listing that is the approved one.
function approvedWorkChange(
  slug: string,
  unit: string,
  recorded: ApprovedStageEvidence,
  artifact: string,
  source: string | null,
  claimed: { model: SourceClaimModel; sha256: string } | null,
  listing: WorkspaceSourceListing | null,
  asked = false,
  theirs?: (key: string) => boolean,
): AcceptedChange {
  const artifactMoved = recorded.artifact !== artifact;
  const sourceMoved = recorded.source !== source;
  const claim = approvedListingClaim(recorded, claimed);
  const paths = !artifactMoved && sourceMoved && claim !== null && listing !== null
    ? sourceListingChangedPaths(listingUnderBoundary(recorded.files!, listing, () => null, theirs), restrictSourceListing(listing, claim))
    : [];
  const pair = (artifactValue: string, sourceValue: string | null): string =>
    [artifactMoved ? artifactValue : null, sourceMoved ? sourceValue : null]
      .filter((value): value is string => value !== null).join(",");
  return {
    checkpoint: "construction-unit", stage: slug, unit,
    changed: paths.length > 0 ? paths : null,
    recorded: pair(recorded.artifact, recorded.source),
    current: pair(artifact, source),
    notice: asked
      ? paths.length > 0
        ? `${renderChangedPaths(paths)} changed after you were asked about Unit ${unit}; carrying on.`
        : `Unit ${unit}'s files changed after you were asked about it; carrying on.`
      : paths.length > 0
        ? `${renderChangedPaths(paths)} changed after you approved Unit ${unit}; carrying on.`
        : `Unit ${unit}'s files changed after you approved it; carrying on.`,
  };
}

// "Review Not Finished" on a verification row: one JSON line from each stage
// whose unfinished review the person let the Unit go on without to that
// stage's run floor then. Empty when the row has none or it is unreadable.
function notFinishedReviews(row: AuditShardEvent | null): Map<string, string> {
  const stages = new Map<string, string>();
  const value = row ? auditBlockField(row.block, "Review Not Finished") : null;
  if (value === null) return stages;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return stages;
    for (const [slug, floor] of Object.entries(parsed)) if (typeof floor === "string") stages.set(slug, floor);
  } catch {
    // Unreadable: no review is recorded as not finished.
  }
  return stages;
}

function reviewsNamed(slugs: readonly string[]): string {
  const names = slugs.map((slug) => findStageBySlug(slug)?.name ?? slug);
  const named = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${named} review${names.length > 1 ? "s" : ""}`;
}

// The one line the person hears when their approval went over reviews that
// did not finish: at a Unit's checkpoint, and at a stage's or a team Unit's
// gate (aidlc-state.ts approve).
export function unfinishedReviewsNotice(slugs: readonly string[], unit?: string): string {
  return `Approved. The ${reviewsNamed(slugs)}${unit ? ` for ${unit}` : ""} did not finish.`;
}

const checkNamed = (unit: string, command: string | null): string => `${unit}'s check, \`${command ?? ""}\``;

// The one line the person hears when their approval went over the Unit's check
// that did not pass, joined to the review's when that did not finish either.
function failedCheckNotice(unit: string, command: string | null, reviews?: readonly string[]): string {
  const check = `${checkNamed(unit, command)}, did not pass.`;
  return reviews ? `Approved. The ${reviewsNamed(reviews)} for ${unit} did not finish, and ${check}` : `Approved. ${check}`;
}

// The step a verification that took the person's words over the check hands on.
function approveStep(unit: string, kind: ConstructionCheckpointKind): string {
  return `The check did not pass, and the person's words are the approval of ${unit} as it is, so run ` +
    `\`${aidlcToolInvocation("bolt")} checkpoint --unit "${unit}" --kind ${kind} --action approve\` at once without ` +
    "asking anything, and say the one line it returns, as written.";
}

// The one line for the person whose words would go over the check, under a
// strict the team locks (the lock the review's waiver reads): it stays required.
function lockedCheckLine(projectDir: string, current: Snapshot): string | null {
  if (personMayApproveOverUnfinishedReview(projectDir, current.state)) return null;
  const lock = resolveGuardPolicy(projectDir, current.state).memoryStrict;
  const { unit, verification_command: command } = current.result;
  return lock ? `Your team set Guard Policy to strict in ${lock.path}, so ${checkNamed(unit, command)}, has to pass ` +
    `before ${unit} is approved. Say if you want me to fix what it found and run it again, or choose another check. ` +
    "Changing that line there changes it." : null;
}

// What ask and approve tell the agent over a check that did not pass: the step
// the person's words already took, or each way on. Null when verify is the step.
function notPassedRefusal(current: Snapshot): string | null {
  const { unit, verification_command: command, next_step: step } = current.result;
  if (step !== undefined) return step;
  if (!current.failedCheck) return null;
  return `${checkNamed(unit, command)}, did not pass, so ${unit} is not approved yet: fix what it found and run the ` +
    "check again; or, if the person chose another check, set it and run that; or, if the person said to approve " +
    `${unit} as it is, verify with --over-failed-check --message <id>.`;
}

function locked<T>(
  projectDir: string,
  fn: () => T extends Promise<unknown> ? never : T,
): T extends Promise<unknown> ? never : T {
  const { space, intent } = resolveWorkflowSelection(projectDir);
  if (!intent) throw new Error("Construction checkpoint requires an active intent.");
  const root = recordDir(projectDir, intent, space);
  return withAuditLock<T>(projectDir, () => {
    if (recordDir(projectDir) !== root) throw new Error("Active intent changed before Construction checkpoint.");
    return fn();
  }, intent, space);
}

function snapshot(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  stateContent?: string,
  sharedEvidence?: ConstructionEvidence,
  personAllows = false,
): Snapshot {
  const unitError = validateUnitName(unit);
  if (unitError) throw new Error(unitError);
  if (kind !== "unit" && kind !== "skeleton") throw new Error("Unknown Construction checkpoint kind.");
  const state = stateContent ?? readStateFile(projectDir);
  const shared = sharedEvidence?.state === state && sharedEvidence.root === recordDir(projectDir)
    ? sharedEvidence : loadConstructionEvidence(projectDir, state);
  const { dag, root, intent, rows, scope, stages, workflow, grant, evidenceState, listing } = shared;
  if (dag.state !== "ok" || !dag.units.includes(unit)) {
    throw new Error(`Unit "${unit}" is not in the authoritative unit DAG.`);
  }
  const errors: string[] = [];
  // A Unit built here before the work went to teams keeps the checkpoint it
  // was asked at: its approval is that Unit's gate at its end, the row the
  // teams' walk reads, so the person's answer is taken as given.
  const enabled = checkpointPolicyEnabled(state) || (
    getField(state, "Construction Checkpoints") === "enabled" &&
    unitsBuiltHereGateOpen(projectDir, state, unitMajorConstructionStageSlugs(scope, state, true).at(-1) ?? "code-generation",
      shared.allRows).has(unit)
  );
  if (!enabled) errors.push("Construction Checkpoints: enabled requires solo Units with an in-scope source-producing stage.");
  if (stages.length === 0) errors.push("No applicable per-unit Construction stages.");
  if (!workflow) errors.push("A current, unambiguous WORKFLOW_STARTED record is required.");
  const autonomous = autonomyGranted(state, grant);
  const humanRequired = kind === "skeleton" || !autonomous;
  const floors: Record<string, string> = {};
  const evidence: unknown[] = [];
  // Said after the stages, in this place: under relaxed and off a review that
  // kept its source binding stands for source that cannot be read here.
  const unreadableAt = errors.length;
  let sourceStages = 0;
  let sourceKeptUnread = 0;
  let rereview: ConstructionCheckpoint["rereview"] = null;
  // Stages whose only gap is a change the one re-check covers; the first in
  // stage order is re-checked, then the next.
  let recheckable = 0;
  let recheckVerdict: string | null = null;
  let recheckChanged: "code" | "documents" = "code";
  const accepted: AcceptedChange[] = [];
  // Whether this work's Guard Policy records a change to a Unit's reviewed
  // work with one line instead of stopping on it, read as the receipt scan
  // reads it.
  let accepting: boolean | null = null;
  const acceptsChanges = (): boolean => (accepting ??= guardPolicyAcceptsChanges(projectDir, state));
  // A jump counts only when it reaches one of this Unit's stages: a jump back
  // to a later stage leaves the Unit's approval as the person gave it.
  const gate = onlyLatest(rows.filter((row) => {
    if (row.event === "WORKFLOW_STARTED") return true;
    if (row.event === "STAGE_JUMPED") return stages.some((stage) => stageJumpReaches(row.block, stage));
    if (row.event !== "GATE_APPROVED" && row.event !== "GATE_REJECTED") return false;
    const rowUnit = auditBlockField(row.block, "Unit");
    if (rowUnit !== null && rowUnit !== unit) return false;
    if (!stages.some((stage) => stagesInRow(row).includes(stage))) return false;
    return row.event === "GATE_REJECTED" ||
      auditBlockField(row.block, "Checkpoint") === checkpointName(kind);
  }));
  // What this Unit's latest approval saw, read for a stage no review re-checks;
  // or, when the person was asked about the Unit since, what they were shown.
  const asked = onlyLatest(rows.filter((row) =>
    row.event === "DECISION_RECORDED" && auditBlockField(row.block, "Checkpoint") === "Construction Unit Approval" &&
    auditBlockField(row.block, "Unit") === unit && auditBlockField(row.block, "Kind") === kind &&
    (gate === null || attemptEventDefinitelyBefore(gate, row))));
  const askedEvidence = asked ? readApprovedEvidence(asked.block, "Asked Evidence") : null;
  const recordedEvidence = askedEvidence ?? (gate?.event === "GATE_APPROVED" && auditBlockField(gate.block, "Unit") === unit
    ? readApprovedEvidence(gate.block) : null);
  const approvedEvidence: Record<string, [string | null, string | null] | [string | null, string, Record<string, string>]> = {};
  const approvedFiles = new Map<string, { files: WorkspaceSourceListing; claim?: SourceClaimModel }>();
  const unreviewed: string[] = [];
  const verification = onlyLatest(rows.filter((row) =>
    row.event === "CHECKPOINT_VERIFICATION_RECORDED" &&
    auditBlockField(row.block, "Unit") === unit &&
    auditBlockField(row.block, "Kind") === kind &&
    eventMatchesClaimAttempt(projectDir, row.block, unit),
  ));
  // The person said to approve the Unit as it is over a review of its that
  // has not finished: in their words now (`personAllows`), or as the
  // verification that took them recorded it, per stage at its run floor. As at
  // a stage gate: never over a strict the team locks.
  const notFinishedBefore = notFinishedReviews(verification);
  const notFinished: string[] = [];
  // Stages whose review ended in the NOT-READY fallback no reviewer gave:
  // ready, and asked about and approved as not finished.
  const endedUnfinished: string[] = [];
  // Stages whose fresh review was edited after the reviewer finished, whose
  // fresh review records the verdict its dispatch dictated, and whose verdict
  // was recorded before any reviewer finished.
  const editedReviews: string[] = [];
  const dictatedReviews: string[] = [];
  const noReviewerReviews: string[] = [];
  let mayGoOn: boolean | null = null;
  const overAllowed = (): boolean => (mayGoOn ??= personMayApproveOverUnfinishedReview(projectDir, state));
  // The unfinished review `rereview` names is one the person may go on without.
  let unfinishedMayGoOn = false;

  // The manifest reads of this check share git's answers, as
  // validateUnitSourceManifestBytes says.
  const claimLook: ReadUnitSourceManifestOptions["claimLook"] = new Map();

  for (const slug of stages) {
    const stage = findStageBySlug(slug);
    if (!stage) throw new Error(`Unknown per-unit Construction stage "${slug}".`);
    const floor = latestMainWorkflowStageRunFloorForProject(projectDir, slug, true, unit, rows);
    floors[slug] = floor;
    const required = filterProducesByKind(stage.produces_kinds, stage.produces ?? [], dag.unitKinds?.get(unit) ?? null);
    if (required.length === 0) {
      evidence.push({ slug, floor, applicable: false });
      continue;
    }
    let lifecycle = shared.lifecycle.get(slug);
    if (!lifecycle) {
      lifecycle = unitLifecycleSnapshot(projectDir, slug, rows, evidenceState, {
        artifactFingerprint: (definition, name) => reviewArtifactFingerprint(projectDir, definition, name, {
          boltDag: dag, stateContent: state, requireRequiredArtifacts: true,
        }),
        keepChangedWaveCompletions: true,
      });
      shared.lifecycle.set(slug, lifecycle);
    }
    // A stage this Unit skipped (UNIT_SKIPPED in its current attempt) owes no
    // outputs, completion, or review. It adds no evidence row either, so the
    // Unit's fingerprint does not change when every Unit has skipped the stage
    // and the stage itself is marked skipped.
    if (lifecycle.skipped.has(unit)) continue;
    let artifact = reviewArtifactFingerprint(projectDir, stage, unit, {
      boltDag: dag, stateContent: state, requireRequiredArtifacts: true,
    });
    if (artifact === null) errors.push(`${slug}: required outputs are missing or unbindable.`);
    const completion = onlyLatest(rows.filter((row) =>
      ["UNIT_STARTED", "UNIT_RESUMED", "UNIT_PAUSED", "UNIT_COMPLETED"].includes(row.event) &&
      auditBlockField(row.block, "Stage") === slug &&
      auditBlockField(row.block, "Unit") === unit &&
      eventMatchesClaimAttempt(projectDir, row.block, unit),
    ));
    // A stage the Unit completed in this attempt counts, whatever its outputs
    // became since: its review re-checks a change, the Guard Policy accepts it,
    // or, with reviews off, the checkpoint holds it and the person is asked.
    if (
      !lifecycle.receipts.has(unit) || completion?.event !== "UNIT_COMPLETED" ||
      auditBlockField(completion.block, "Run floor") !== floor
    ) errors.push(`${slug}: current Unit completion evidence is missing or stale.`);

    let source: string | null = null;
    let claimed: { model: SourceClaimModel; sha256: string } | null = null;
    if (stage.workspace_requires) {
      sourceStages++;
      // The manifest reader validates the claim model; independently refuse
      // links and a manifest changing between that read and its byte binding.
      try {
        const path = recordFileTargetOrThrow(root, `construction/${unit}/${slug}/source-manifest.json`);
        const bytes = readRegularFileNoFollowOrThrow(path, "Unit source manifest");
        const manifest = readUnitSourceManifest(projectDir, slug, unit, { claimLook });
        if (
          !manifest.ok ||
          manifest.rawBytesSha256 !== committedTextSha256(bytes)
        ) {
          errors.push(`${slug}: ${manifest.ok ? "source manifest changed while reading" : manifest.reason}`);
        } else if (listing !== null) {
          source = unitSourceFingerprint(listing, manifest, manifest.rawBytesSha256);
          claimed = { model: { claims: manifest.claims, prefixes: manifest.prefixes }, sha256: manifest.rawBytesSha256 };
        }
      } catch {
        errors.push(`${slug}: source manifest is missing or unbindable.`);
      }
    }
    const ownSource = source;
    let onlyRuleMoved = false;
    let keptFiles: WorkspaceSourceListing | null = null;
    let keptClaim: SourceClaimModel | null = null;
    const reviewClass = stage.reviewer
      ? resolveReviewClass(stage.review_class ?? "adversarial", scope, state)
      : "none";
    let review: AuditShardEvent | null = null;
    let waived = false;
    // The person approved this Unit as it was over this stage's review, and
    // that review's verdict came in after: it is on record, and the approval
    // stands on the review as it was then, so the Unit is not asked about again.
    let lateVerdict = false;
    if (reviewClass !== "none") {
      let receipts = shared.receipts.get(slug);
      if (!receipts) {
        receipts = freshReviewReceipts(projectDir, evidenceState, stage, {
          boltDag: dag, reviewClass,
          attemptWindow: reviewAttemptWindow(projectDir, evidenceState, stage, shared.allRows),
          sourceState: shared.source,
          claimLook,
        });
        shared.receipts.set(slug, receipts);
      }
      accepted.push(...receipts.acceptedChanges.filter((change) => change.unit === unit));
      review = onlyLatest(rows.filter((row) =>
        row.event === "REVIEW_COMPLETED" &&
        auditBlockField(row.block, "Stage") === slug &&
        auditBlockField(row.block, "Unit") === unit &&
        auditBlockField(row.block, "Reviewer") === stage.reviewer &&
        eventMatchesClaimAttempt(projectDir, row.block, unit),
      ));
      const precedingRows = review ? rows.filter((row) => attemptEventDefinitelyBefore(row, review!)) : [];
      const reviewFloor = latestMainWorkflowStageRunFloorForProject(
        projectDir, slug, true, unit, precedingRows,
      );
      const request = onlyLatest(precedingRows.filter((row) =>
        row.event === "REVIEW_REQUESTED" &&
        auditBlockField(row.block, "Stage") === slug &&
        auditBlockField(row.block, "Unit") === unit &&
        auditBlockField(row.block, "Reviewer") === stage.reviewer &&
        auditBlockField(row.block, "Iteration") === auditBlockField(review!.block, "Iteration") &&
        eventMatchesClaimAttempt(projectDir, row.block, unit),
      ));
      const binding = request ? reviewRequestBindingFromBlock(request.block) : null;
      lateVerdict = review !== null && request !== null && gate?.event === "GATE_APPROVED" &&
        auditBlockField(gate.block, "Unit") === unit && auditBlockField(gate.block, "Review") === "not finished" &&
        notFinishedBefore.get(slug) === floor &&
        attemptEventDefinitelyBefore(request, gate) && attemptEventDefinitelyBefore(gate, review);
      // Another Unit's own reviewed build of a path this Unit claims, or any
      // change to its code or documents the Guard Policy accepts, is not a
      // change to this Unit's approved work: its review's binding still holds.
      // So is source the Guard Policy keeps without a compare: the reviewed
      // listing not on this machine, the Unit's list of files changed after
      // its review, or source that cannot be read here. And so is source where
      // only a folder left the count since, as the receipts found.
      // Values the review recorded over raw line endings read in their current form.
      const reviewedSource = review ? currentFingerprintForm(auditBlockField(review.block, "Unit Source Fingerprint")) : null;
      const sourceKept = receipts.unitSourceKept.has(unit) && acceptsChanges();
      if (
        stage.workspace_requires && reviewedSource !== null && reviewedSource !== source && (
          sourceKept || (source !== null && (
            receipts.unitSourceAttributed.has(unit) || receipts.unitRuleMoved.has(unit) ||
            (receipts.unitSourceMoved.has(unit) && acceptsChanges())
          ))
        )
      ) {
        if (source === null && listing === null) sourceKeptUnread++;
        source = reviewedSource;
        onlyRuleMoved = receipts.unitRuleMoved.has(unit);
      }
      const reviewedArtifact = review ? currentFingerprintForm(auditBlockField(review.block, "Artifact Fingerprint")) : null;
      if (
        artifact !== null && reviewedArtifact !== null && reviewedArtifact !== artifact &&
        receipts.unitVerdicts.has(unit) && acceptsChanges()
      ) artifact = reviewedArtifact;
      const reviewMissing = (
        !review || !receipts.unitVerdicts.has(unit) ||
        !binding || (
          !completionCarriesVerifiedReview(projectDir, binding, review.block) &&
          // A written review not on this machine keeps its recorded verdict.
          !(acceptsChanges() && reviewRecordNotHere(projectDir, binding, review.block))
        ) ||
        receipts.unitPending.has(unit) || receipts.openBoltUnits.has(unit) ||
        reviewFloor !== floor ||
        reviewedArtifact !== artifact ||
        auditBlockField(review.block, "Iteration") !== String(receipts.unitIterations.get(unit)) ||
        (stage.workspace_requires && (
          source === null ||
          reviewedSource !== source ||
          auditBlockField(review.block, "Source Freshness Bypass") !== null ||
          auditBlockField(review.block, "Unit Source Binding Bypass") !== null
        ))
      );
      // The Unit's own review was asked for in this attempt and has not
      // finished: no verdict yet, or NOT-READY with a pass left.
      const pending = receipts.unitPending.get(unit);
      if (
        reviewMissing && pending !== undefined && pending.verificationFailed !== true &&
        (personAllows || notFinishedBefore.get(slug) === floor) && overAllowed()
      ) {
        notFinished.push(slug);
        waived = true;
      } else if (reviewMissing) {
        errors.push(`${slug}: current artifact/source-bound terminal review evidence is required.`);
        // Only the reviewed code or documents moved (no review is waiting):
        // the one recovery review re-checks them. So does readable code the
        // review no longer binds (its list of files changed, or the listing it
        // saw is not on this machine).
        // Under strict, a written review not on this machine (a teammate's
        // clone) cannot be checked here: the one re-check is a fresh review,
        // never a refusal that nothing clears.
        const recordNotHere = review !== null && review !== undefined && binding !== null && !acceptsChanges() &&
          !completionCarriesVerifiedReview(projectDir, binding, review.block) &&
          reviewRecordNotHere(projectDir, binding, review.block);
        const changed = receipts.unitSourceMoved.get(unit) ??
          (review && (
            currentFingerprintForm(auditBlockField(review.block, "Artifact Fingerprint")) !== artifact ||
            (receipts.unitStale.has(unit) && listing !== null)
          ) ? receipts.unitStaleProgress.get(unit) : undefined);
        // That review still counts as waiting for its verdict, so the re-check
        // repeats that same pass (the one still waiting, after a review in
        // several passes) and records it again here.
        const retryPending = changed === undefined && recordNotHere;
        const moved = changed ?? (retryPending
          ? {
            nextIteration: receipts.unitPending.get(unit)?.iteration ?? receipts.unitIterations.get(unit) ?? 1,
            recoverySpent: false,
          }
          : undefined);
        // A jump back or a reopen starts the Unit's work again: a review asked
        // for before it is not this run's, so with none asked for since, the
        // step is this run's first request.
        const latestRequest = onlyLatest(rows.filter((row) =>
          row.event === "REVIEW_REQUESTED" &&
          auditBlockField(row.block, "Stage") === slug &&
          auditBlockField(row.block, "Unit") === unit &&
          auditBlockField(row.block, "Reviewer") === stage.reviewer &&
          !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:") &&
          eventMatchesClaimAttempt(projectDir, row.block, unit),
        ));
        const requestedThisRun = latestRequest !== null && latestMainWorkflowStageRunFloorForProject(
          projectDir, slug, true, unit, rows.filter((row) => attemptEventDefinitelyBefore(row, latestRequest)),
        ) === floor;
        if (requestedThisRun && review && moved && !moved.recoverySpent && (!receipts.unitPending.has(unit) || retryPending)) {
          const reviewer = stage.reviewer!;
          const iteration = moved.nextIteration;
          recheckable++;
          rereview ??= {
            stage: slug, reviewer, iteration,
            command: renderReviewRequestCommand({
              projectDir, stage: slug, reviewer, unit, iteration, ...(retryPending ? { retryPending: true } : {}),
            }),
          };
        } else if (pending !== undefined) {
          // The step that finishes the Unit's own review: the same request
          // again, or the next pass after a NOT-READY's repair.
          const reviewer = stage.reviewer!;
          const iteration = pending.state === "repair-required" ? pending.iteration + 1 : pending.iteration;
          recheckable++;
          if (rereview === null) {
            rereview = {
              stage: slug, reviewer, iteration,
              command: renderReviewRequestCommand({
                projectDir, stage: slug, reviewer, unit, iteration,
                ...(pending.state === "retry-required" ? { retryPending: true } : {}),
              }),
              unfinished: receipts.awaitingVerdict?.has(unit) || pending.didNotFinish ? "no-verdict" : "not-ready",
            };
            unfinishedMayGoOn = pending.verificationFailed !== true;
          }
        } else if (!requestedThisRun && !receipts.openBoltUnits.has(unit)) {
          // The Unit's review was never asked for in this run of its work: the
          // step is its first request, at the pass the review log expects.
          const reviewer = stage.reviewer!;
          const iteration = reviewAttemptAccounting(
            projectDir, reviewAttemptWindow(projectDir, state, stage, shared.allRows), state, stage, reviewer, unit,
            undefined, { eventFilter: (row) => reviewAttemptEventMatchesCurrentClaim(projectDir, state, unit, row) },
          ).requestCount + 1;
          recheckable++;
          rereview ??= {
            stage: slug, reviewer, iteration,
            command: renderReviewRequestCommand({ projectDir, stage: slug, reviewer, unit, iteration }),
            first: true,
          };
        }
      } else if (review && reviewCompletionDidNotFinish(projectDir, review.block)) {
        endedUnfinished.push(slug);
      } else if (request && auditBlockField(request.block, "Recovery") === "stale-receipt") {
        // A re-check of code alone asked about the documents the review before
        // it saw; a re-check of documents asked about new ones.
        const prior = onlyLatest(precedingRows.filter((row) =>
          row.event === "REVIEW_COMPLETED" && attemptEventDefinitelyBefore(row, request) &&
          auditBlockField(row.block, "Stage") === slug &&
          auditBlockField(row.block, "Unit") === unit &&
          auditBlockField(row.block, "Reviewer") === stage.reviewer,
        ));
        if (prior) {
          recheckVerdict = auditBlockField(review!.block, "Verdict");
          if (auditBlockField(prior.block, "Artifact Fingerprint") !== auditBlockField(request.block, "Artifact Fingerprint")) {
            recheckChanged = "documents";
          }
        }
      }
    }
    if (review && reviewCompletionEdited(review.block) && !acceptsChanges()) editedReviews.push(slug);
    if (review && reviewCompletionDictated(review.block) && !acceptsChanges()) dictatedReviews.push(slug);
    if (review && reviewCompletionWithoutReviewer(review.block) && !acceptsChanges()) noReviewerReviews.push(slug);
    if (reviewClass === "none" || waived) {
      // No review re-checks this stage (or the person let the Unit go on
      // without it): a later change to the work the person approved, which
      // its Guard Policy accepts, keeps the approved values in the
      // fingerprint and is said once.
      const recorded = inCurrentForm(recordedEvidence?.get(slug));
      // Work recorded before a folder left the source stands where the files kept
      // with it show it. No whole listing of that moment is kept without a review,
      // so a folder left out beside its manifest is compared as recorded, NuGet's
      // packages/ apart.
      if (stage.workspace_requires) unreviewed.push(slug);
      const standing = recorded && recorded.floor === floor && recorded.source !== source && source !== null
        ? approvedListingClaim(recorded, claimed) : null;
      // So does one the person left a folder out of themselves since they gave it.
      const theirs = recorded?.files && standing && listing ? leftOutInTheirWords(projectDir, {
        checkpoint: "construction-unit", stage: slug, unit, given: askedEvidence !== null ? asked : gate,
      }, rows, recorded.files, listing) : undefined;
      if (recorded?.files && standing && listing && unitSourceStands(recorded.files, listing, standing, () => null, theirs)) {
        source = recorded.source;
        keptFiles = recorded.files;
        keptClaim = standing;
      }
      if (
        recorded && recorded.floor === floor && artifact !== null &&
        (source !== null) === Boolean(stage.workspace_requires) &&
        (recorded.source !== null) === (source !== null) &&
        (recorded.artifact !== artifact || recorded.source !== source) &&
        acceptsChanges()
      ) {
        accepted.push(approvedWorkChange(slug, unit, recorded, artifact, source, claimed, listing, askedEvidence !== null, theirs));
        artifact = recorded.artifact;
        source = recorded.source;
        keptFiles = recorded.files;
        keptClaim = approvedListingClaim(recorded, claimed);
      }
    }
    const asClaimed = (source === ownSource || onlyRuleMoved) && claimed && listing;
    const files = source === null ? null : asClaimed ? restrictSourceListing(asClaimed, claimed!.model) : keptFiles;
    const claim = asClaimed ? claimed!.model : keptClaim;
    if (files !== null && source !== null) approvedFiles.set(slug, { files, ...(claim ? { claim } : {}) });
    // The files recorded beside a value are the ones it is the sum of.
    approvedEvidence[slug] = files !== null && source !== null && !onlyRuleMoved && files.size <= APPROVED_FILES_CAP
      ? [artifact, source, Object.fromEntries(files)]
      : [artifact, source];
    evidence.push({
      slug, floor, artifact, source, review_class: reviewClass,
      // Receipt presence/currentness is checked above. Re-recording the same
      // evidence is not a change to the approved work.
      reviewer: reviewClass === "none" ? null : stage.reviewer ?? null,
      review_verdict: review && !lateVerdict ? auditBlockField(review.block, "Verdict") : null,
    });
  }
  if (listing === null && (sourceStages === 0 || sourceKeptUnread < sourceStages)) {
    errors.splice(unreadableAt, 0, "The Unit's source boundary cannot be fingerprinted.");
  }
  if (sourceStages === 0) errors.push("No applicable stage supplies the Unit's source manifest.");
  if (errors.length !== recheckable) rereview = null;
  const [record, olderRecord] = checkpointRecordForms(projectDir, root);
  const fingerprintFor = (recordPath: string, stagesEvidence: unknown[] = evidence): string => digest({
    version: 1, intent, record: recordPath, kind, unit,
    unit_kind: dag.unitKinds?.get(unit) ?? null,
    workflow: workflow ? digest(workflow.block) : null,
    claim: claimAttemptFields(projectDir, unit),
    stages: stagesEvidence,
  });
  const fresh = fingerprintFor(record);
  // The same evidence as it was recorded before: Windows wrote the record
  // folder with backslashes, and documents were hashed with their raw line
  // endings. Those forms are no change to keep over a scope change, and they
  // still count.
  const rawForm = (value: unknown): unknown => typeof value === "string" ? rawFingerprintForm(value) ?? value : value;
  const rawEvidence = (evidence as Array<Record<string, unknown>>).map((entry) =>
    ({ ...entry, ...("artifact" in entry ? { artifact: rawForm(entry.artifact), source: rawForm(entry.source) } : {}) }));
  const olderForms = new Set([
    fingerprintFor(olderRecord), fingerprintFor(record, rawEvidence), fingerprintFor(olderRecord, rawEvidence),
  ]);
  olderForms.delete(fresh);
  const kept = fingerprintKeptOverScopeChange(rows, workflow, unit, kind, fresh, stages, approvedEvidence, floors);
  const fingerprint = kept !== null && !olderForms.has(kept) ? kept : fresh;
  const isFingerprint = (value: string | null | undefined): boolean =>
    value === fingerprint || (value !== null && value !== undefined && olderForms.has(value));
  const proofPath = proofRelativePath(unit, kind);
  const proof = readProof(root, proofPath);
  const proofFile = proof;
  const ready = errors.length === 0;
  // The latest check and its row are this Unit's, on its files as they are,
  // with this command and run floor, run to its end (not stopped or failing to run).
  const ranWith = (
    commandSha256: string | undefined,
    proof: ReturnType<typeof proofFromVerificationRow> = proofFile,
  ): boolean => ready && proof !== null &&
    commandSha256 !== undefined &&
    proof.kind === kind && proof.unit === unit &&
    proof.command_sha256 === commandSha256 &&
    isFingerprint(proof.fingerprint) &&
    proof.evidence_unchanged === true && proof.signal === null && proof.error === null &&
    typeof proof.finished_at === "string" && verification !== null &&
    auditBlockField(verification.block, "Run floor") === floors[stages.at(-1)!] &&
    auditBlockField(verification.block, "Verification Id") === proof.id &&
    isFingerprint(auditBlockField(verification.block, "Fingerprint")) &&
    auditBlockField(verification.block, "Command SHA-256") === commandSha256;
  const verifiedWith = (
    commandSha256: string | undefined,
    proof: ReturnType<typeof proofFromVerificationRow> = proofFile,
  ): boolean => ranWith(commandSha256, proof) && proof!.verified === true && proof!.exit_code === 0 &&
    auditBlockField(verification!.block, "Verified") === "true";
  // The person approved the Unit as it is over that check, which did not pass,
  // in the message its row records; never over a strict the team locks.
  const liftedWith = (
    commandSha256: string | undefined,
    proof: ReturnType<typeof proofFromVerificationRow> = proofFile,
  ): boolean => ranWith(commandSha256, proof) && !verifiedWith(commandSha256, proof) &&
    auditBlockField(verification!.block, "Check Not Passed") === CHECK_NOT_PASSED &&
    auditBlockField(verification!.block, "Message Id") !== null && overAllowed();
  const verifiedNow = verifiedWith(shared.verificationCommand?.sha256);
  const gateApprovedWith = (commandSha256: string | undefined): boolean => gate?.event === "GATE_APPROVED" &&
    auditBlockField(gate.block, "Unit") === unit &&
    auditBlockField(gate.block, "Stage") === stages.at(-1) &&
    auditBlockField(gate.block, "Stages") === stages.join(", ") &&
    auditBlockField(gate.block, "Gate Scope") === "unit-end" &&
    isFingerprint(auditBlockField(gate.block, "Fingerprint")) &&
    commandSha256 !== undefined &&
    auditBlockField(gate.block, "Verification Command SHA-256") === commandSha256 &&
    auditBlockField(gate.block, "Run floor") === floors[stages.at(-1)!] &&
    eventMatchesClaimAttempt(projectDir, gate.block, unit) &&
    (auditBlockField(gate.block, "User Input") === "Approve" ||
      (kind !== "skeleton" && auditBlockField(gate.block, "Autonomous") === "true"));
  const gateApproved = gateApprovedWith(proof?.command_sha256);
  // A Unit approved under an earlier verification command keeps its approval
  // when the person approves a new command: the new one checks the Units
  // still to be approved.
  let verified = verifiedNow || (gateApproved && verifiedWith(proof?.command_sha256));
  // So does one approved over its check under an earlier command.
  let lifted = !verified &&
    (liftedWith(shared.verificationCommand?.sha256) || (gateApproved && liftedWith(proof?.command_sha256)));
  let approved = (verified || lifted) && gateApproved;
  let restored: ConstructionCheckpointProof | null = null;
  // A checkout with no proof file at all (a fresh clone, another machine):
  // the committed verification row stands in for it, for a Unit already
  // approved whose evidence is unchanged since. Nothing is run again.
  if (!approved && proof === null && verification !== null && proofFileAbsent(root, proofPath)) {
    const committed = proofFromVerificationRow(verification.block, kind, unit);
    if (committed && gateApprovedWith(committed.command_sha256) &&
      (verifiedWith(committed.command_sha256, committed) || liftedWith(committed.command_sha256, committed))) {
      verified = committed.verified;
      lifted = !verified;
      approved = true;
      // Asked about again, the approval binds to the verification it stands
      // on. The committed row records no output, so none is shown.
      restored = {
        version: 4, ...committed,
        command_label: shared.verificationCommand?.sha256 === committed.command_sha256
          ? shared.verificationCommand.label : "",
        started_at: committed.finished_at ?? "recorded",
        stdout_bytes: 0, stderr_bytes: 0, stdout_sha256: "", stderr_sha256: "", stdout_tail: "", stderr_tail: "",
      };
    }
  }
  if (!approved && approvalKeptOverScopeChange(rows, workflow, unit, stages, approvedEvidence, floors)) approved = true;
  const approvedBefore = gate?.event === "GATE_APPROVED" && auditBlockField(gate.block, "Unit") === unit &&
    auditBlockField(gate.block, "Run floor") === floors[stages.at(-1)!];
  // The person chose Redo for one of this Unit's stages after approving it, and
  // the work's Guard Policy accepts changes: what comes back is new work, asked
  // about once as that. Strict keeps the re-check of a change.
  const redone = approvedBefore && gate !== null && rows.some((row) =>
    row.event === "ARTIFACT_REUSED" && auditBlockField(row.block, "Decision") === "redo" &&
    stages.includes(auditBlockField(row.block, "Stage") ?? "") && reuseIsForUnit(row, unit) &&
    attemptEventDefinitelyBefore(gate, row)) && acceptsChanges();
  // A re-check of documents during the Unit's build is its usual checkpoint.
  const rechecked = recheckVerdict === null || approved || (recheckChanged === "documents" && !approvedBefore)
    ? null
    : {
      verdict: recheckVerdict, approved_before: approvedBefore, changed: recheckChanged,
      ...(redone ? { redone: true as const } : {}),
    };
  const unfinishedStages = stages.filter((slug) => notFinished.includes(slug) || endedUnfinished.includes(slug));
  return {
    root, rows, state, verificationCommand: shared.verificationCommand, accepted,
    waiverMessage: verification ? auditBlockField(verification.block, "Message Id") : null,
    approvedEvidence: JSON.stringify(approvedEvidence),
    approvedFiles,
    unreviewed,
    overAllowed: rereview?.unfinished !== undefined && unfinishedMayGoOn && overAllowed(),
    waivedStages: notFinished,
    failedCheck: !verifiedNow && !lifted && ranWith(shared.verificationCommand?.sha256),
    result: {
      kind, unit, stages, fingerprint, verified, approved,
      human_required: humanRequired, enabled, ready, errors,
      verification_command: (shared.verificationCommand ?? shared.approvedElsewhere)?.label ?? null,
      command_authorized: shared.verificationCommand !== null,
      ...(unfinishedStages.length > 0 ? {
        review_not_finished: notFinished.length > 0
          ? { stages: unfinishedStages, approved_in_words: true as const }
          : { stages: unfinishedStages, question: `Approve ${unit}? Its ${reviewsNamed(unfinishedStages)} did not finish.` },
      } : {}),
      ...(lifted ? { check_not_passed: { approved_in_words: true as const } } : {}),
      ...(lifted && !approved ? { next_step: approveStep(unit, kind) } : {}),
      ...(editedReviews.length > 0 ? { review_edited: { stages: editedReviews } } : {}),
      ...(dictatedReviews.length > 0 ? { review_dictated: { stages: dictatedReviews } } : {}),
      ...(noReviewerReviews.length > 0 ? { review_no_reviewer: { stages: noReviewerReviews } } : {}),
      run_floor: floors[stages.at(-1)!] ?? "unstarted#0",
      run_floors: floors, proof_path: `${root}/${proofPath}`, verification: proof ?? restored,
      rereview, rechecked,
      ...(asked && !approved ? { asked: true as const } : {}),
    },
  };
}

export function resolveConstructionCheckpoint(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  stateContent?: string,
  evidence?: ConstructionEvidence,
): ConstructionCheckpoint {
  return snapshot(projectDir, unit, kind, stateContent, evidence).result;
}

/**
 * `listing` with the walking skeleton's files for `stage` laid over it, as the
 * person approved them at its own checkpoint, the files it deleted gone: the
 * swarm builds the Units after the skeleton, so its first landing starts from
 * it. `listing` as it is without a current approval, for another intent than
 * the active one, or when the evidence cannot be read. Without a claim that
 * reads the approved files back (a manifest changed since), a file the
 * skeleton deleted reads as before. Reads only; records nothing.
 */
export function afterApprovedSkeleton(
  projectDir: string,
  stage: string,
  listing: WorkspaceSourceListing,
  intent?: string,
  space?: string,
): WorkspaceSourceListing {
  try {
    if (stateFilePath(projectDir, intent, space) !== stateFilePath(projectDir)) return listing;
    const state = readStateFile(projectDir);
    if (!constructionSkeletonOn(state)) return listing;
    const dag = resolveBoltDag(projectDir);
    const skeleton = dag.state === "ok" ? dag.batches.flat()[0] : undefined;
    if (skeleton === undefined) return listing;
    const current = snapshot(projectDir, skeleton, "skeleton", state);
    const approved = current.result.approved ? current.approvedFiles.get(stage) : undefined;
    if (approved === undefined) return listing;
    const { files, claim } = approved;
    const outside = claim === undefined ? [...listing] : [...listing].filter(([key]) => !sourceClaimCovers(key, claim));
    return new Map([...outside, ...files]);
  } catch {
    return listing;
  }
}

/**
 * The changes to approved Units' work that their Guard Policy accepted, for
 * every approved Unit but `except`. Such a Unit stays approved, so nothing
 * verifies it again: the next checkpoint's verify and the Construction stage's
 * own check record these, and recordAcceptedChanges says each once.
 */
export function approvedUnitChanges(
  projectDir: string,
  stateContent: string,
  except?: string,
): { changeControlRead: boolean; acceptedChanges: AcceptedChange[] } {
  const acceptedChanges: AcceptedChange[] = [];
  if (!checkpointPolicyEnabled(stateContent)) return { changeControlRead: false, acceptedChanges };
  let evidence: ConstructionEvidence;
  try {
    evidence = loadConstructionEvidence(projectDir, stateContent);
  } catch {
    return { changeControlRead: false, acceptedChanges };
  }
  if (evidence.dag.state !== "ok") return { changeControlRead: false, acceptedChanges };
  const order = evidence.dag.batches.flat();
  for (const unit of evidence.dag.units) {
    if (unit === except) continue;
    try {
      const current = snapshot(projectDir, unit, constructionCheckpointKind(stateContent, unit, order), stateContent, evidence);
      if (current.result.approved) acceptedChanges.push(...current.accepted);
    } catch {
      // Missing, stale or malformed evidence is unfinished work.
    }
  }
  return { changeControlRead: acceptedChanges.length > 0, acceptedChanges };
}

/**
 * The approved Units whose approval alone holds the files of a stage, as no
 * review checks them again, with those files. Empty where nothing was approved
 * at a Unit's end, before the evidence is read.
 */
export function unitsHeldByApproval(
  projectDir: string,
  rows: readonly AuditShardEvent[],
): { unit: string; stage: string; files: WorkspaceSourceListing }[] {
  if (!rows.some((row) => row.event === "GATE_APPROVED" && auditBlockField(row.block, "Gate Scope") === "unit-end")) return [];
  const held: { unit: string; stage: string; files: WorkspaceSourceListing }[] = [];
  try {
    const evidence = loadConstructionEvidence(projectDir);
    if (evidence.dag.state !== "ok") return [];
    const order = evidence.dag.batches.flat();
    for (const unit of evidence.dag.units) {
      const current = snapshot(projectDir, unit, constructionCheckpointKind(evidence.state, unit, order), evidence.state, evidence);
      if (!current.result.approved) continue;
      for (const stage of current.unreviewed) {
        const files = current.approvedFiles.get(stage)?.files;
        if (files !== undefined) held.push({ unit, stage, files });
      }
    }
  } catch {
    // Missing, stale or malformed evidence is unfinished work.
  }
  return held;
}

function requireReady(current: Snapshot): void {
  const result = current.result;
  if (!result.ready) {
    const step = result.rereview;
    const finish = step?.unfinished === "not-ready"
      ? `repair what it found, request the next pass with \`${step.command}\`, record the verdict, then verify`
      : `request it again with \`${step?.command}\`, record the verdict, then verify`;
    // The person may let the Unit go on without a review that did not finish;
    // a strict the team locks keeps it required, and the agent finishes it
    // without asking them.
    const rereview = !step ? ""
      : step.first
        ? ` The ${reviewsNamed([step.stage])} for ${result.unit} was never asked for in this run of its work: ` +
          `request it with \`${step.command}\`, ` +
          "record the verdict, then verify."
      : !step.unfinished
        ? ` What ${step.stage} reviewed changed since its review: request the re-check with \`${step.command}\`, record the verdict, then verify.`
        : ` The ${reviewsNamed([step.stage])} for ${result.unit} ` +
          `${step.unfinished === "no-verdict" ? "did not finish" : "is NOT-READY with a pass left"}. ` +
          (current.overAllowed
            ? `If the person said to approve ${result.unit} as it is, verify with --over-unfinished-review ` +
              "--message <id>, the id of the message they said it in; " +
              `otherwise finish the review: ${finish}.`
            : `Finish it first, without asking the person: ${finish}.`);
    throw new Error(`Construction checkpoint is not ready: ${result.errors.join(" ")}${rereview}`);
  }
}

// The check writes its output to files, so a verbose suite is never cut short
// by a memory cap; the proof keeps each stream's size, digest and tail.
function capturedOutput(path: string): { bytes: number; sha256: string; tail: Buffer } {
  const hash = createHash("sha256");
  const keep = CHECK_OUTPUT_TAIL_BYTES + 4;
  let tail = Buffer.alloc(0);
  let bytes = 0;
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
      const part = chunk.subarray(0, read);
      hash.update(part);
      bytes += read;
      tail = Buffer.concat([tail, part]);
      if (tail.length > keep) tail = tail.subarray(tail.length - keep);
    }
  } finally {
    closeSync(fd);
  }
  return { bytes, sha256: hash.digest("hex"), tail };
}

function outputTail(output: Buffer | null): string {
  if (output === null) return "";
  let start = Math.max(0, output.length - CHECK_OUTPUT_TAIL_BYTES);
  if (start > 0) {
    // A byte-bounded tail may start inside a UTF-8 code point.
    while (start < output.length && (output[start]! & 0xc0) === 0x80) start++;
  }
  // Keep newlines and tabs; every other C0/C1 control byte becomes U+FFFD.
  return output.subarray(start).toString("utf-8").replace(
    /\p{Cc}/gu,
    (char) => (char === "\n" || char === "\t" ? char : "\ufffd"),
  );
}

function lastJson(text: string | null | undefined): Record<string, unknown> | null {
  const line = (text ?? "").split(/\r?\n/).findLast((entry) => entry.trim().startsWith("{"));
  try {
    return line === undefined ? null : JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// What the Unit's checks still find, beside its checkpoint question: read
// from their latest results (the checkpoint's verify fired them), nothing
// fired here. None, or an unreadable record, says nothing.
function unitCheckNotices(projectDir: string, unit: string, kind: ConstructionCheckpointKind, stages: readonly string[]): string[] {
  const [command, ...args] = aidlcEngineCommand("state", [
    "checkpoint-checks", "--unit", unit, "--kind", kind, "--stages", stages.join(","), "--notices", "--project-dir", projectDir,
  ], fileURLToPath(new URL("./aidlc-state.ts", import.meta.url)));
  const result = spawnSync(command, args, {
    encoding: "utf-8", env: { ...process.env, AIDLC_PROJECT_DIR: projectDir }, timeout: EXTENDED_SUBPROCESS_TIMEOUT_MS,
  });
  const notices = result.status === 0 ? lastJson(result.stdout)?.notices : null;
  return Array.isArray(notices) ? notices.filter((line): line is string => typeof line === "string") : [];
}

// The Unit's gate checks, fired on its own outputs before its verification:
// the state tool's `checkpoint-checks` (fireGateSensors and
// enforceBlockingGateSensors, which this module cannot load). A blocking check
// that does not pass is that command's refusal, and the step it names (Fix
// findings, or the person's Override retried here) is the agent's; what ran is
// returned for the verification row, with the fingerprint the checks saw.
function unitGateChecks(
  projectDir: string, unit: string, kind: ConstructionCheckpointKind,
  current: Pick<ConstructionCheckpoint, "stages" | "human_required">,
  override: { requested: boolean; input?: string; keys?: string[] },
): { fields: Record<string, string>; overridden: string[] } {
  if (current.stages.length === 0) return { fields: {}, overridden: [] };
  const [command, ...args] = aidlcEngineCommand("state", [
    "checkpoint-checks", "--unit", unit, "--kind", kind, "--stages", current.stages.join(","),
    ...(current.human_required ? ["--person-answers"] : []),
    ...(override.requested ? ["--override-blocking-sensors", "--user-input", override.input ?? ""] : []),
    ...(override.keys !== undefined ? ["--override-keys", override.keys.join(",")] : []),
    "--project-dir", projectDir,
  ], fileURLToPath(new URL("./aidlc-state.ts", import.meta.url)));
  const result = spawnSync(command, args, {
    encoding: "utf-8", env: { ...process.env, AIDLC_PROJECT_DIR: projectDir },
    timeout: EXTENDED_SUBPROCESS_TIMEOUT_MS,
  });
  if (result.status === null) {
    throw new Error(`${unit}'s checks did not finish, so it is not verified. Run ${aidlcToolInvocation("bolt")} checkpoint ` +
      `--action verify --unit "${unit}" --kind ${kind} again.`);
  }
  if (result.status !== 0) {
    const refusal = lastJson(result.stdout) ?? lastJson(result.stderr);
    throw new Error(typeof refusal?.error === "string"
      ? refusal.error
      : `${unit}'s checks could not run, so it is not verified: ${(result.stderr || result.stdout || String(result.error ?? "")).trim()}`);
  }
  const reply = lastJson(result.stdout);
  const fields = reply?.fields;
  const overridden = Array.isArray(reply?.overridden) ? reply.overridden.filter((key): key is string => typeof key === "string") : [];
  return { fields: fields !== null && typeof fields === "object" ? fields as Record<string, string> : {}, overridden };
}

export async function verifyConstructionCheckpoint(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  options: {
    overUnfinishedReview?: boolean; overFailedCheck?: boolean; timeoutMs?: number; message?: string;
    overrideBlockingSensors?: boolean; userInput?: string;
  } = {},
): Promise<ConstructionCheckpoint> {
  // The person's "approve it as it is": the message the agent names
  // (--message), proved, is what lets the Unit go on without its review, or
  // over its check, as each flag names.
  let over: string | null = null;
  if ((options.overUnfinishedReview === true || options.overFailedCheck === true) && options.message !== undefined) {
    const proof = proveMessage(projectDir, options.message, "request", { request: true });
    if ("refusal" in proof) throw new Error(proof.refusal);
    over = proof.message.id;
  }
  const overReview = options.overUnfinishedReview === true ? over : null;
  const overCheck = options.overFailedCheck === true ? over : null;
  // A check that formats or regenerates the Unit's files changes what it
  // checked, so it runs once more against the files as they are now.
  const timeoutMs = verificationTimeoutMs(options.timeoutMs);
  const override = { requested: options.overrideBlockingSensors === true, input: options.userInput };
  const first = await verifyOnce(projectDir, unit, kind, false, overReview, overCheck, timeoutMs, override);
  if (!first.rerun) return first.result;
  // The line about an accepted change is said once, on whichever run made it.
  // The check changed the files, so the Unit's gate checks read them again.
  const second = (await verifyOnce(projectDir, unit, kind, true, overReview, overCheck, timeoutMs, { ...override, keys: first.overridden })).result;
  const notices = [...(first.result.change_notices ?? []), ...(second.change_notices ?? [])];
  return notices.length > 0 ? { ...second, change_notices: notices } : second;
}

const CHECK_KEPT_CHANGING =
  "The check changed this Unit's files each time it ran, so no one version of them passed. " +
  "Use a check that leaves the files as they are, then verify again.";

async function verifyOnce(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  secondRun: boolean,
  // The message the person said to approve it as it is in, proved; null when they said nothing of it now.
  overUnfinishedReview: string | null,
  // The same, when they said it over the Unit's check that did not pass.
  overFailedCheck: string | null,
  timeoutMs: number,
  // The person's Override at a blocking check on the Unit, when they chose it.
  override: { requested: boolean; input?: string; keys?: string[] } = { requested: false },
): Promise<{ result: ConstructionCheckpoint; rerun: boolean; overridden: string[] }> {
  const personAllows = overUnfinishedReview !== null;
  const before = locked(projectDir, () => {
    withdrawProtectedQuestions(projectDir, "*");
    const current = snapshot(projectDir, unit, kind, undefined, undefined, personAllows);
    requireReady(current);
    const lockLine = overFailedCheck === null ? null : lockedCheckLine(projectDir, current);
    if (lockLine !== null) throw new Error(lockLine);
    // A change to this Unit's reviewed work that its Guard Policy accepts is
    // recorded and said once, before the person is asked to approve; so is one
    // to another approved Unit's work that no step has said yet.
    const changes = [...approvedUnitChanges(projectDir, current.state, unit).acceptedChanges, ...current.accepted];
    if (changes.length > 0) governedGuardPolicy(projectDir, current.state);
    const notices = recordAcceptedChanges(projectDir, changes);
    const authorization = current.verificationCommand;
    if (!authorization) {
      throw new Error("Construction verification requires the state's command and a matching current VERIFICATION_COMMAND_RECORDED receipt. " +
        verificationCommandRecovery(undefined, undefined, undefined, current.result.verification_command ?? undefined));
    }
    const proof: ConstructionCheckpointProof = {
      version: 4, id: randomUUID(), kind, unit, fingerprint: current.result.fingerprint,
      command_sha256: authorization.sha256, command_label: authorization.label,
      started_at: new Date().toISOString(), finished_at: null,
      exit_code: null, signal: null, error: null,
      stdout_bytes: 0, stderr_bytes: 0,
      stdout_sha256: EMPTY_OUTPUT_SHA256, stderr_sha256: EMPTY_OUTPUT_SHA256,
      stdout_tail: "", stderr_tail: "",
      evidence_unchanged: false, verified: false,
    };
    // Starting a new check revokes an earlier pass, including after a crash.
    writeRecordFileNoFollow(current.root, proofRelativePath(unit, kind), `${JSON.stringify(proof, null, 2)}\n`);
    const selection = resolveWorkflowSelection(projectDir);
    return { ...current, proof, notices, command: authorization.command, intent: selection.intent!, space: selection.space };
  });
  // The Unit's gate checks run on the files this verification is bound to,
  // after the earlier pass is revoked above, so a refusal leaves nothing to
  // ask over; outside the lock, since a check's dispatch takes it.
  const checks = unitGateChecks(projectDir, unit, kind, before.result, override);
  // Match swarm checkConverged: preserve Bash project checks where available.
  const command = process.platform === "win32"
    ? process.env.ComSpec ?? "cmd.exe"
    : existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  // cmd.exe parses the authorized shell text itself. /s strips only these
  // outer quotes; argv escaping would turn its inner quotes into literal \".
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", `"${before.command}"`]
    : ["-c", before.command];
  const outputDir = mkdtempSync(join(tmpdir(), "aidlc-check-"));
  const outPath = join(outputDir, "stdout");
  const errPath = join(outputDir, "stderr");
  let check: VerificationProcessResult;
  let stdout: ReturnType<typeof capturedOutput>;
  let stderr: ReturnType<typeof capturedOutput>;
  try {
    const outFd = openSync(outPath, "w");
    const errFd = openSync(errPath, "w");
    try {
      check = await runVerificationProcess(command, args, projectDir, outFd, errFd, timeoutMs);
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    stdout = capturedOutput(outPath);
    stderr = capturedOutput(errPath);
  } finally {
    for (const path of [outPath, errPath]) {
      try { unlinkSync(path); } catch { /* already gone */ }
    }
    try { rmdirSync(outputDir); } catch { /* already gone */ }
  }
  const proof: ConstructionCheckpointProof = {
    ...before.proof,
    finished_at: new Date().toISOString(), exit_code: check.status,
    signal: check.signal,
    stdout_bytes: stdout.bytes, stderr_bytes: stderr.bytes,
    stdout_sha256: stdout.sha256, stderr_sha256: stderr.sha256,
    stdout_tail: outputTail(stdout.tail), stderr_tail: outputTail(stderr.tail),
    error: check.error?.message ?? null,
  };
  return withAuditLock(projectDir, () => {
    // Pin the proof to the intent where verification began even if a command
    // changes the active cursor. No proof is written into the new selection.
    const stillOurs = readProof(before.root, proofRelativePath(unit, kind))?.id === proof.id;
    if (!stillOurs) throw new Error("Construction checkpoint verification was superseded by another check.");
    let after: Snapshot;
    try {
      after = snapshot(projectDir, unit, kind, undefined, undefined, personAllows);
    } catch (error) {
      proof.error = `Evidence became unavailable after check: ${String(error)}`;
      writeRecordFileNoFollow(before.root, proofRelativePath(unit, kind), `${JSON.stringify(proof, null, 2)}\n`);
      throw error;
    }
    proof.evidence_unchanged = after.root === before.root &&
      after.result.ready && after.result.fingerprint === before.result.fingerprint &&
      after.verificationCommand?.sha256 === proof.command_sha256;
    const passed = proof.exit_code === 0 && proof.signal === null && proof.error === null;
    // A check that ran to its end and changed the Unit's files, whether it
    // passed or failed (a fixer that exits non-zero once it fixed something),
    // runs once more; the second run decides.
    const changedByCheck = proof.signal === null && proof.error === null && !proof.evidence_unchanged &&
      after.root === before.root && after.result.ready && after.verificationCommand?.sha256 === proof.command_sha256;
    if (changedByCheck && secondRun) proof.error = CHECK_KEPT_CHANGING;
    proof.verified = passed && proof.error === null && proof.evidence_unchanged;
    writeRecordFileNoFollow(before.root, proofRelativePath(unit, kind), `${JSON.stringify(proof, null, 2)}\n`);
    if (after.root !== before.root) throw new Error("Active intent changed during Construction verification.");
    // The waiver it records stands on the message the person said it in: named now, or carried from the last one.
    const waiverMessage = overUnfinishedReview ?? overFailedCheck ?? before.waiverMessage;
    // Their "approve it as it is" over a check that did not pass on these
    // files: named now, or kept from the last check, with this same command.
    const overCheck = !proof.verified && proof.evidence_unchanged && proof.signal === null && proof.error === null &&
      waiverMessage !== null &&
      (overFailedCheck !== null || (before.result.check_not_passed !== undefined &&
        before.result.verification?.command_sha256 === proof.command_sha256)) &&
      personMayApproveOverUnfinishedReview(projectDir, before.state);
    appendAuditEntryUnlocked("CHECKPOINT_VERIFICATION_RECORDED", {
      Unit: unit,
      Kind: kind,
      Stage: before.result.stages.at(-1)!,
      Stages: before.result.stages.join(", "),
      "Verification Id": proof.id,
      Fingerprint: proof.fingerprint,
      "Command SHA-256": proof.command_sha256,
      "Exit Code": String(proof.exit_code),
      Verified: String(proof.verified),
      "Run floor": before.result.run_floor,
      ...(before.waivedStages.length > 0 ? {
        "Review Not Finished": JSON.stringify(Object.fromEntries(before.waivedStages
          .map((stage) => [stage, before.result.run_floors[stage]]))),
      } : {}),
      ...(overCheck ? { "Check Not Passed": CHECK_NOT_PASSED } : {}),
      ...((before.waivedStages.length > 0 || overCheck) && waiverMessage ? { "Message Id": waiverMessage } : {}),
      ...claimAttemptFields(projectDir, unit),
      ...(proof.evidence_unchanged ? checks.fields : {}),
    }, projectDir);
    const result = resolveConstructionCheckpoint(projectDir, unit, kind);
    return {
      result: before.notices.length > 0 ? { ...result, change_notices: before.notices } : result,
      rerun: changedByCheck && !secondRun,
      overridden: checks.overridden,
    };
  }, before.intent, before.space);
}

// The stages a checkpoint's approval or rejection decides ("Gate Stages"): its
// stages less any that is [S] for every Unit. That decision records the open
// findings of these stages, and the Review brief shown at the checkpoint
// (aidlc-review-brief.ts unitOwnApproval) lists the same stages.
export function checkpointGateStages(checkpoint: ConstructionCheckpoint, state: string): string[] {
  const skipped = new Set(
    parseCheckboxes(state)
      .filter((entry) => entry.state === "skipped")
      .map((entry) => entry.slug),
  );
  return checkpoint.stages.filter((stage) => !skipped.has(stage));
}

// The checkpoint gate row. "Stages" is the checkpoint's identity and names
// every stage in it, including one kept after it went [S] through per-unit
// skips. "Gate Stages" is what the row gates: readers of a rejection treat it
// as a new attempt for exactly those stages (gateRejectionMatchesAttempt in
// aidlc-lib.ts). A stage that is [S] for every Unit is left out, so Request
// Changes cannot reopen a stage that nothing will direct again, the same as a
// whole-stage skip. With no such stage the row is unchanged.
function gateFields(
  projectDir: string,
  checkpoint: ConstructionCheckpoint,
  state: string,
): Record<string, string> {
  return {
    Unit: checkpoint.unit,
    Stage: checkpoint.stages.at(-1)!,
    Stages: checkpoint.stages.join(", "),
    "Gate Stages": checkpointGateStages(checkpoint, state).join(", "),
    "Gate Scope": "unit-end",
    Checkpoint: checkpointName(checkpoint.kind),
    Fingerprint: checkpoint.fingerprint,
    "Run floor": checkpoint.run_floor,
    "Run floors": JSON.stringify(checkpoint.run_floors),
    ...(checkpoint.verification ? { "Verification Command SHA-256": checkpoint.verification.command_sha256 } : {}),
    ...claimAttemptFields(projectDir, checkpoint.unit),
  };
}

function approvalTarget(current: Snapshot) {
  return {
    kind: "unit" as const, unit: current.result.unit, checkpointKind: current.result.kind,
    fingerprint: current.result.fingerprint, verificationId: current.result.verification?.id ?? "",
    commandSha256: current.verificationCommand?.sha256 ?? "",
  };
}

export function askConstructionCheckpoint(
  projectDir: string, unit: string, kind: ConstructionCheckpointKind, session: string,
): ConstructionCheckpoint {
  return locked(projectDir, () => {
    const current = snapshot(projectDir, unit, kind);
    if (!current.result.enabled || current.result.stages.length === 0) {
      throw new Error("Construction checkpoints are not enabled or have no applicable stages.");
    }
    if (!current.result.ready || !current.result.verified) {
      throw new Error(notPassedRefusal(current) ?? `Verify the current Construction checkpoint first, before asking for approval. Run ${aidlcToolInvocation("bolt")} checkpoint --unit "${unit}" --kind ${kind} --action verify and require verified: true.`);
    }
    // The person may have answered while the Unit's review ran: their words
    // typed in this chat after it was asked for and before any other question
    // was asked (gateWordsSinceUnitReview), read before this question's own
    // row, are its reply, kept as a reply typed after it is, for the conductor
    // to read.
    const earlier = gateWordsSinceUnitReview(projectDir, session, unit, current.result.stages);
    withdrawProtectedQuestions(projectDir, session);
    const asked = askedQuestionFields(projectDir, {
      type: "unit-checkpoint", shows: questionShows([current.result.fingerprint]), chat: session,
    });
    appendAuditEntryUnlocked("DECISION_RECORDED", {
      Checkpoint: "Construction Unit Approval", Unit: unit, Kind: kind,
      Stage: current.result.stages.at(-1)!, Fingerprint: current.result.fingerprint,
      Session: session, Options: APPROVAL_GATE_CHOICES.join(","),
      // What the person is shown, so a change before their answer is said
      // once instead of asking again (relaxed and off).
      "Asked Evidence": current.approvedEvidence, "Run floors": JSON.stringify(current.result.run_floors),
      ...asked,
    }, projectDir);
    const question = mintProtectedQuestion(projectDir, {
      kind: "checkpoint-approval", session, target: approvalTarget(current), choices: APPROVAL_GATE_CHOICES,
    });
    const leftOut = leftOutLine(current.result.stages
      .filter((slug) => findStageBySlug(slug)?.workspace_requires === true)
      .map((slug) => join(current.root, "construction", unit, slug, "traceability.json")));
    const offer = current.result.stages.map((slug) => findStageBySlug(slug))
      .map((stage) => stage ? reviewCheckOffer(projectDir, stage, unit) : null).find((found) => found !== null) ?? null;
    const changedFiles = current.result.stages.includes("code-generation")
      ? unheardBroughtFilesLine(projectDir, readStateFile(projectDir), session, true, unit)
      : null;
    // With their reply already in, the question is not shown: the line about
    // their files rides the next step the agent speaks from instead.
    const carried = changedFiles !== null && earlier !== null &&
      addPendingPersonLines(projectDir, session, [changedFiles.line]);
    if (changedFiles !== null && (earlier === null || carried)) markPersonLinesHeard(projectDir, session, [changedFiles.key]);
    const findings = unitCheckNotices(projectDir, unit, kind, current.result.stages);
    const result = {
      ...current.result,
      question_id: asked[QUESTION_ID_FIELD],
      ...(findings.length === 0 ? {} : { check_findings: findings.join(" ") }),
      ...(leftOut === null ? {} : { left_out: leftOut }),
      ...(changedFiles === null || carried ? {} : { changed_files: changedFiles.line }),
      ...(offer === null ? {} : { check_offer: offer.offer }),
    };
    if (earlier === null) return result;
    const words = earlier.map((reply) => reply.words).join("\n").slice(-PROTECTED_RESPONSE_WORDS_MAX_CHARS);
    markProtectedQuestionReplied(projectDir, question);
    writeProtectedResponse(projectDir, {
      version: 1, session, challengeId: question.challengeId,
      responseSha256: createHash("sha256").update(words, "utf-8").digest("hex"),
      words,
      at: isoTimestamp(),
      replies: earlier.slice(-PROTECTED_RESPONSE_REPLIES_MAX),
    });
    return { ...result, earlier_reply: words };
  });
}

// A Unit checkpoint's reply the agent names: after the Unit's review was
// requested in the checkpoint's stages, else after their start.
function namedReply(
  projectDir: string, stages: readonly string[], unit: string, message: string | undefined,
): { message: string; floor: string | null } | undefined {
  return message === undefined ? undefined : { message, floor: protectedReplyFloor(projectDir, stages, [unit]) };
}

export function approveConstructionCheckpoint(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  reply?: string,
  session = "",
  findingDispositions?: ApprovalFindingDispositions,
  // The message the agent read the approval from, when it names one.
  message?: string,
): ConstructionCheckpoint {
  // The conductor read the person's reply and reports their approval. The
  // receipt records it beside the person's own words, kept by the human-turn
  // hook; nothing here second-guesses the conductor's reading.
  return locked(projectDir, () => {
    const current = snapshot(projectDir, unit, kind);
    requireReady(current);
    // Over a check that did not pass, only the person's words approve the Unit.
    const overCheck = current.result.check_not_passed !== undefined;
    if (!current.result.verified && !overCheck) {
      throw new Error(notPassedRefusal(current) ?? `Verify the current Construction checkpoint before approval: a matching CHECKPOINT_VERIFICATION_RECORDED receipt and passing proof are required. Run ${aidlcToolInvocation("bolt")} checkpoint --unit "${unit}" --kind ${kind} --action verify.`);
    }
    const humanRequired = current.result.human_required || reply !== undefined || overCheck;
    // The person's "approve it as it is", which the verification took, is the
    // approval; nothing more is asked of them.
    const inWords = current.result.review_not_finished?.approved_in_words === true || overCheck;
    let theirs: Record<string, string> = {};
    if (humanRequired && inWords) {
      // Already approved from their words: an approve run again records nothing more.
      if (current.result.approved) return current.result;
      // Their words are the message the verification took their approval from.
      const named = current.waiverMessage === null ? null : readMessage(projectDir, current.waiverMessage);
      theirs = {
        ...(named?.words ? { "Person Reply": personsWordsText(named.words) } : {}),
        ...(current.waiverMessage ? { "Message Id": current.waiverMessage } : {}),
      };
    } else if (humanRequired) {
      requireProtectedResponse(projectDir, session, {
        kind: "checkpoint-approval", targetDigest: protectedTargetDigest(approvalTarget(current)), choice: "Approve",
      }, namedReply(projectDir, current.result.stages, unit, message));
      theirs = protectedResponseFields(readProtectedResponse(projectDir, session));
    } else if (current.result.approved) {
      return current.result;
    }
    const rechecked = snapshot(projectDir, unit, kind);
    if (!(rechecked.result.verified || rechecked.result.check_not_passed) ||
      rechecked.root !== current.root ||
      rechecked.result.fingerprint !== current.result.fingerprint ||
      rechecked.result.verification?.id !== current.result.verification?.id ||
      rechecked.result.human_required !== current.result.human_required) {
      throw new Error("Construction checkpoint evidence changed before approval.");
    }
    // A change made after the person was asked, which the Guard Policy
    // accepts, is said once here, with their approval.
    if (rechecked.accepted.length > 0) governedGuardPolicy(projectDir, rechecked.state);
    const notices = recordAcceptedChanges(projectDir, rechecked.accepted);
    // The person let the Unit go on without a review that did not finish: the
    // approval says so, and so does the one line they hear.
    const notFinished = rechecked.result.review_not_finished;
    if (rechecked.result.check_not_passed) {
      notices.push(failedCheckNotice(unit, rechecked.result.verification_command, notFinished?.stages));
    } else if (notFinished) notices.push(unfinishedReviewsNotice(notFinished.stages, unit));
    const gate = gateFields(projectDir, rechecked.result, rechecked.state);
    appendAuditEntryUnlocked("GATE_APPROVED", {
      ...gate,
      "Verification Id": rechecked.result.verification!.id,
      "Approved Evidence": rechecked.approvedEvidence,
      ...(humanRequired ? { Session: session } : {}),
      ...(humanRequired ? { "User Input": "Approve" } : { Autonomous: "true" }),
      ...theirs,
      ...(notFinished ? { Review: "not finished" } : {}),
      ...(rechecked.result.check_not_passed ? { Check: "not passed" } : {}),
      ...findingDispositions?.(
        gate["Gate Stages"].split(", ").filter(Boolean), [unit], humanRequired ? "person" : "nobody",
      ),
      ...(humanRequired ? personGitNameField(projectDir) : {}),
    }, projectDir);
    if (humanRequired) consumeProtectedQuestion(projectDir, session);
    const result = resolveConstructionCheckpoint(projectDir, unit, kind);
    return notices.length > 0 ? { ...result, change_notices: notices } : result;
  });
}

/**
 * Whether the person approved this Unit at its checkpoint over its review of
 * `stage` that did not finish. The stage's own gate then needs no verdict for
 * the Unit: the person already let it go on without one.
 */
export function approvedOverUnfinishedReview(
  projectDir: string,
  stateContent: string,
  stage: string,
  unit: string,
): boolean {
  if (!checkpointPolicyEnabled(stateContent)) return false;
  try {
    const dag = resolveBoltDag(projectDir);
    if (dag.state !== "ok" || !dag.units.includes(unit)) return false;
    const kind = constructionCheckpointKind(stateContent, unit, dag.batches.flat());
    const checkpoint = resolveConstructionCheckpoint(projectDir, unit, kind, stateContent);
    return checkpoint.approved && checkpoint.review_not_finished?.stages.includes(stage) === true;
  } catch {
    // Missing, stale or malformed evidence is no approval.
    return false;
  }
}

export function rejectConstructionCheckpoint(
  projectDir: string,
  unit: string,
  kind: ConstructionCheckpointKind,
  _reply: string,
  givenReason: string,
  session = "",
  message?: string,
  rejectedFindings?: RejectedFindingDispositions,
): ConstructionCheckpoint {
  // The conductor read the person's reply as a change request. What they said
  // to change is the reason: the conductor's --reason when given, otherwise the
  // person's own words, which the receipt keeps verbatim either way.
  return locked(projectDir, () => {
    const current = snapshot(projectDir, unit, kind);
    if (!current.result.enabled || current.result.stages.length === 0) {
      throw new Error("Construction checkpoints are not enabled or have no applicable stages.");
    }
    requireProtectedResponse(projectDir, session, {
      kind: "checkpoint-approval", targetDigest: protectedTargetDigest(approvalTarget(current)), choice: "Request Changes",
    }, namedReply(projectDir, current.result.stages, unit, message));
    const response = readProtectedResponse(projectDir, session);
    const reason = givenReason.trim() || changeRequestWords(response?.words);
    const userInput = "Request Changes";
    if (isNonAnswer(reason) || reason.length > 8192 || hasUnsafeSingleLineCharacter(reason)) {
      throw new Error("Request Changes needs what the person asked to change, on one line, in --reason.");
    }
    const rechecked = snapshot(projectDir, unit, kind);
    if (current.root !== rechecked.root || current.result.fingerprint !== rechecked.result.fingerprint) {
      throw new Error("Construction checkpoint evidence changed before rejection.");
    }
    const gate = gateFields(projectDir, rechecked.result, rechecked.state);
    appendAuditEntryUnlocked("GATE_REJECTED", {
      ...gate,
      Session: session,
      "User Input": userInput, Feedback: reason, Reason: reason,
      ...protectedResponseFields(response),
      ...rejectedFindings?.(gate["Gate Stages"].split(", ").filter(Boolean), [unit]),
      ...personGitNameField(projectDir),
    }, projectDir);
    consumeProtectedQuestion(projectDir, session);
    return resolveConstructionCheckpoint(projectDir, unit, kind);
  });
}
