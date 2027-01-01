// Swarm convergence referee — the deterministic verdict surface the conductor consults.
//
// The swarm follows the recorded Construction execution policy inside a live
// harness session. That session — the conductor — owns the fan-out (N parallel
// Task calls, or an inline Dynamic Workflow when AIDLC_USE_SWARM=1) and the retry
// loop. A bun subprocess cannot issue Task calls, so the worker-dispatch layer is
// NOT here. What lives here is everything that must be deterministic: the
// convergence verdict, the anti-tamper guard, the serialised merge-back, the audit
// taxonomy, and the typed failure envelope.
//
// THE SPLIT (three concerns): the conductor owns fan-out + loop drive (knowledge);
// this tool owns the convergence verdict + merge + audit (determinism); the human
// grants autonomy and takes the baton on the envelope (judgement).
//
// FOUR SUBCOMMANDS (no retry counter or retry cap):
//   prepare  --batch <n> --units <a,b,c> [--base <branch>] [--concurrency <n>]
//            [--degraded-from <subagent|ultracode>] [--repo <name>] [--resume-existing]
//       Fork an isolated git worktree per unit (aidlc-worktree create +
//       aidlc-bolt start --worktree) and emit SWARM_STARTED once for the units
//       whose worktrees were successfully prepared.
//       --repo selects the sibling repo the batch's worktrees fork inside (a
//       multi-repo intent requires it; single-repo infers the lone repo); the
//       resolved name is forwarded to every aidlc-worktree create + bolt start.
//       The anti-tamper baseline is each worktree's OWN HEAD: nothing is stored;
//       check/finalize re-derive the pristine bytes with `git diff --quiet HEAD`.
//       Runs before any worker, so it cannot fold into check.
//       --degraded-from records a loud downgrade (AIDLC_USE_SWARM=1 but the
//       Workflow tool was unavailable, so the conductor ran the subagent floor):
//       emits SWARM_DEGRADED. The driver-SELECTION read (AIDLC_USE_SWARM) is
//       conductor-side — this tool only learns a degrade happened via the flag.
//       --resume-existing resumes a current swarm-batch Request Changes. It
//       preserves surviving source/history and archives framework records, or
//       creates a new child when native source landing removed the old one.
//       Both paths require current Plan Approval or a protected continuation
//       under a lowered plan-approval fence before dispatch.
//   check <unit> [--check-cmd <cmd>] [--test-file <path>] [--show-output] [--timeout-ms <ms>]
//       Single-unit verdict: the authorized Construction Verification Command,
//       with or without checkpoints (a supplied --check-cmd must match it)
//       (--show-output: the command's own output on stderr as it runs, for a
//       worker or reviewer running the Unit's tests; exit 0 = green,
//       the AUTHORITATIVE signal — a worker's own success claim is never trusted)
//       plus an anti-tamper compare of the protected file against its content at
//       HEAD. The command is stopped after 30 minutes unless --timeout-ms sets
//       another limit; a stopped run reports reason "error" and says so in
//       detail. Prints {unit, converged, tampered, reason}; exits 0 iff the unit is
//       GENUINELY converged (green AND no blocking tamper), non-zero otherwise.
//       Emits no audit - it informs the conductor's retry decision (knowledge), it
//       does not commit anything. Same input -> same verdict, however many times
//       called.
//   finalize --batch <n> --units <a,b,c> --claimed <a,b> [--check-cmd <cmd>]
//            [--test-file <path>] [--reasons <unit>=<reason>,...] [--timeout-ms <ms>]
//       The AUTHORITATIVE gate. The conductor's claimed-converged set is an
//       explicit input and the only thing finalize trusts from it. For each
//       claimed unit, RE-RUN the check (green + no blocking tamper) and, when the
//       current stage declares a reviewer, require that unit's matching
//       post-BOLT_STARTED REVIEW_COMPLETED receipt before any merge. A unit named
//       in --claimed but red or unreviewed on disk is refused the merge and lands
//       in the failure envelope (the lying-conductor guard). Serialised HOLD-MERGE
//       merge-back of the genuine passes only, then emit the full SWARM_* audit
//       trail + the typed envelope + exit 0/2. --reasons carries the conductor's
//       typed attribution for a DECLINED (unclaimed) unit — unsatisfiable /
//       budget-exhausted / cap-exhausted — recorded faithfully (the conductor
//       judges WHY a unit gave up; the tool only records it, never for a claimed
//       unit, whose reason is always the tool's own re-verify verdict).
//   take-over --batch <n> --message <id>
//       The person asked this chat to build a side-by-side batch another chat
//       started: proves the message, records SWARM_TAKEN_OVER with their words
//       and this chat, and `next` hands this chat the batch from then on.
//   allow-change <file>... --message <id>
//       The person asked for files in the main checkout to change while the
//       Units are built, which a strict Guard Policy holds for the landings:
//       proves the message, records MAIN_CHECKOUT_CHANGE_ALLOWED with their
//       words for the current attempt, and prints the one line they hear.
//
// WHY STATELESS / NO CAP CONSTANT. "The cap" is three jobs on three concerns — the
// verdict (determinism -> check), the retry decision (knowledge -> the conductor,
// which judges "one more try vs unsatisfiable"), and the runaway backstop
// (determinism -> the harness's run-mode-aware Stop-hook ceiling). A per-unit
// counter here would make determinism do the knowledge job and is redundant on
// the other drivers (the ultracode script's cap is its `for`-bound; /goal's is
// its turn-clause). So this tool holds none of it: check is advisory, finalize is
// authoritative (re-verifies at the merge gate), so a red unit cannot merge even
// if the conductor lies or misremembers.
//
// COMPOSES existing tools, does NOT reimplement them:
//   - aidlc-worktree create        -> the isolated git worktree per unit
//   - aidlc-bolt start --worktree  -> state/audit/runtime-graph fork into it
//   - aidlc-bolt complete --merge  -> the AIDLC-data merge back to the base
//   - aidlc-bolt release-merge     -> release the existing per-Bolt HOLD-MERGE
//     lock before a serialised merge (idempotent — safe if never held). The merge
//     phase is serial (a one-at-a-time loop), so only one merge is ever in flight.
//   - aidlc-bolt fail              -> close a failed unit's Bolt lifecycle
//     (BOLT_FAILED paired with the BOLT_STARTED that `start --worktree` emitted).

import {
  droppedTrackedPathsMessage, droppedTrackedPathsUnknown, reviewedSourceMoved, sourceBoundaryDroppedTrackedPaths,
  unitStartCommit,
} from "./aidlc-swarm-source.ts";
import { offerStep } from "./aidlc-source-words.ts";
import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS, LONG_SUBPROCESS_TIMEOUT_MS, EXTENDED_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { type Dirent, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAuditEntry } from "./aidlc-audit.ts";
import { gitCommonDirOf } from "./aidlc-git.ts";
import { commandChat } from "./aidlc-questions.ts";
import { hostNamesThisChat } from "./aidlc-record-core.ts";
import { swarmBuildingChat } from "./aidlc-swarm-checkpoints.ts";
import { verificationTimeoutMs } from "./aidlc-construction-checkpoints.ts";
import {
  assertNoSymlinkInChainOrThrow,
  activeIntentUuid,
  attemptEventDefinitelyBefore,
  auditBlockField,
  auditShardDir,
  authorizedVerificationCommand,
  boltWorktreeBaseCommit,
  ENGINE_DIR,
  unitPlainName,
  withdrawProtectedQuestions,
  boltSlugForUnit,
  BoltIdentityError,
  filterProducesByKind,
  filteredRawIndexEntries,
  findAllEvents,
  getField,
  guardPolicyAcceptsChanges,
  recordAcceptedChanges,
  renderChangedPaths,
  type AcceptedChange,
  isRegularFile,
  latestMainWorkflowStageRunFloor,
  latestMainWorkflowStageRunFloorForProject,
  legacyBoltIdentity,
  mainCheckoutChangeRefusal,
  mainCheckoutChangeRunFloor,
  mainCheckoutHeldByTeam,
  mainCheckoutPathKey,
  maximalAttemptEvents,
  parseArgs,
  parseRefsList,
  personsWordsText,
  parseSourceListing,
  readAuditShardEvents,
  readActiveDirectiveMarker,
  readUnitSourceManifest,
  readUnitSourceSnapshot,
  readRegularFileNoFollowOrThrow,
  readStateFile,
  removeSlug,
  recordDir,
  relativeRecordDir,
  reviewArtifactFingerprint,
  reviewArtifactBytesSnapshot,
  reviewedSourceEvidencePath,
  reviewedSourceRef,
  resolveAuditWorktreePath,
  resolveBoltDag,
  resolveBoltIdentity,
  resolveConstructionRepo,
  resolveProjectDir,
  resolveWorkflowSelection,
  resolveStage,
  sourceListingSha256,
  stateFilePath,
  setFieldStrict,
  recordedSourceListingUnderCurrentBoundary,
  sameWorkspaceSource,
  shapeSourceSnapshotIndex,
  sourceRawDiffNameExcludedPaths,
  sourceClaimCovers,
  sourceListingEntriesEqual,
  type SourceClaimModel,
  toPosix,
  UNBINDABLE_FINGERPRINT,
  unclaimableIgnoredSourceKeys,
  validateUnitName,
  verificationCommandDetails,
  verificationCommandRecovery,
  worktreeAuditFilePath,
  worktreeRuntimeGraphPath,
  workspaceSourceEmbeddedGitPaths,
  workspaceSourceFingerprint as worktreeSourceFingerprint,
  workspaceSourceState,
  readWorkspaceSourceSnapshot,
  workspaceSourceListing,
  workspaceSourceSnapshotPaths,
  worktreeStateFilePath,
  worktreeReviewAttemptProjection,
  withAuditLock,
  writeBufferAtomic,
  writeStateFile,
  type AuditShardEvent,
  type BoltIdentity,
  type WorkflowSelection,
  committedTextSha256,
  currentFingerprintForm,
} from "./aidlc-lib.ts";
import { messagesSince, proveMessage, requestMessageStep } from "./aidlc-message-store.ts";
import { codeGenerationPlanNamedPaths } from "./aidlc-plan-approval-ask.ts";
import { quoted } from "./aidlc-recorded-switches.ts";
import { aidlcDispatcherInvocation, bunLaunchFlags, compiledExecutable } from "./aidlc-runtime-paths.ts";
import {
  beginCodeGeneration,
  bindCodeGenerationWorktreeApproval,
  codeGenerationDiscardedBase,
  codeGenerationExecutionAllowed,
  codeGenerationRecordDir,
  evaluateCodeGenerationApproval,
  questionsFileApprovalFingerprint,
  readCodeGenerationWorktreeSourceBaseline,
  validateCodeGenerationWorktreeApproval,
  validateCodeGenerationForkApproval,
  UnitsNotBuiltAtOnceError,
  WorktreeHoldsItsOwnWorkError,
} from "./aidlc-testing-posture.ts";

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));

// The typed reason enum the conductor branches on. budget-exhausted stays valid
// for the ultracode driver's token ceiling; cap-exhausted is the loop-ended-
// without-convergence sense; error covers a tamper / lying-claim / plumbing fault.
type FailureReason = "unsatisfiable" | "budget-exhausted" | "cap-exhausted" | "error";

// The driver the conductor degraded away from (records the loud downgrade).
type DriverName = "subagent" | "ultracode";
const DRIVER_VALUES: DriverName[] = ["subagent", "ultracode"];

// The typed reasons the conductor may attribute to a DECLINED unit (one it did
// not claim converged). Judging WHICH applies is the conductor's knowledge call
// (D-I) — the tool only records it, exactly as it records --claimed and
// --degraded-from. `error` is excluded: it is the tool's OWN verdict for a
// claimed-but-red / tampered unit, never a conductor-supplied attribution.
const DECLINED_REASONS: FailureReason[] = ["unsatisfiable", "budget-exhausted", "cap-exhausted"];

interface UnitResult {
  unit: string;
  status: "converged" | "failed";
  reason?: FailureReason;
  detail?: string;
  tampered?: boolean;
  /** Lines for the person: a change kept under relaxed or off, a record edit that could not be merged. */
  change_notices?: string[];
}

interface SourceBinding {
  fingerprint: string;
  commit: string;
}

interface ReceiptCheck {
  error: string | null;
  artifactFingerprint?: string;
  sourceFingerprint?: string;
  /** The worktree's fingerprint finalize checked, when it binds the reviewed one past ignored files. */
  checkedSourceFingerprint?: string;
  unitSourceFingerprint?: string;
  /** Changes kept under a relaxed or off Guard Policy, recorded once at finalize. */
  accepted?: AcceptedChange[];
  /** The Unit's manifest changed after its review and the review was kept. */
  manifestKept?: boolean;
}

interface ReviewedRecordSnapshotEntry {
  logicalPath: string;
  bytes: Buffer | null;
}

/** A record file the worker changed outside the stage folders, as it started and as the Unit left it. */
interface RecordEdit {
  logicalPath: string;
  base: Buffer | null;
  unit: Buffer | null;
}

interface ReviewedRecordSnapshot {
  entries: ReviewedRecordSnapshotEntry[];
  edits: RecordEdit[];
  /** The Unit's own stage folder, where a version that could not be merged is saved. */
  stageFolder: string;
}

interface SwarmAttemptStamp {
  stage: string;
  floor: string;
}

// --- Sibling-tool composition (synchronous; these calls are quick) ----------

interface ToolRun {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runTool(toolFile: string, args: string[], projectDir: string): ToolRun {
  const executable = compiledExecutable();
  const noun = toolFile.replace(/^aidlc-/, "").replace(/\.ts$/, "");
  const command = executable
    ? [executable, "engine", noun, ...args, "--project-dir", projectDir]
    : [process.execPath, ...bunLaunchFlags(), join(TOOLS_DIR, toolFile), "--project-dir", projectDir, ...args];
  const result = spawnSync(command[0], command.slice(1), {
    encoding: "utf-8",
    cwd: projectDir,
    timeout: LONG_SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, AIDLC_PROJECT_DIR: projectDir },
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

// --- The deterministic verdict primitives -----------------------------------

// Tool-owned convergence signal. Running the project's check command in the
// worktree (exit 0 = green) is the AUTHORITATIVE green check — a worker's own
// claim of success is never trusted (it could fake a pass).
//
// Run via a shell rather than a hardcoded `bash` argv, because `bash` is ENOENT
// on native Windows PowerShell: launching bash with a -c argument makes every
// convergence check spuriously fail there. We pick the shell so the command
// runs on every platform AND keeps its original interpreter on POSIX:
//   - win32: shell:true → cmd.exe (bash is unavailable; there is no other
//     choice, and a Construction check command on Windows is written for it).
//   - POSIX with /bin/bash present: shell:"/bin/bash" → preserves the exact
//     bash interpreter, so a bash-only check command (`[[ ]]`, process
//     substitution, arrays) keeps working. Bare shell:true would route through
//     /bin/sh, which on dash-default distros (Debian/Ubuntu) would regress
//     those bashisms - so we keep bash where it exists.
//   - POSIX without /bin/bash: shell:true → /bin/sh (best available).
// Exit-code semantics (0 = converged) and the project-check backstop agree across
// all three.
//
// Shell interpretation is intentional only after command authorization has been
// resolved from the parent intent.
// With `showOutput` the command's own output goes to this tool's stderr as it
// runs, so a worker sees its tests as if it had run them; stdout keeps the one
// verdict line. Without it the output goes nowhere: the verdict reads only the
// exit status, and held output over spawnSync's buffer limit would stop a
// passing command and lose its status.
// `timedOut` says the run hit `timeoutMs` and was stopped before it finished:
// its output just ends, so without it a long suite read as a failing project.
function checkConverged(
  cwd: string,
  checkCmd: string,
  showOutput = false,
  timeoutMs = EXTENDED_SUBPROCESS_TIMEOUT_MS,
): { converged: boolean; timedOut: boolean } {
  const shell =
    process.platform !== "win32" && existsSync("/bin/bash")
      ? "/bin/bash"
      : true;
  const result = spawnSync(checkCmd, {
    cwd,
    timeout: timeoutMs,
    shell,
    stdio: showOutput ? ["ignore", 2, 2] : "ignore",
  });
  return {
    converged: result.status === 0,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}

// The limit a check runs under: --timeout-ms when given, read and validated
// exactly as `bolt checkpoint --action verify` reads its own, else the
// 30-minute default.
function swarmCheckTimeout(flags: Record<string, string>): number {
  const raw = flags["timeout-ms"] as string | undefined;
  try {
    return verificationTimeoutMs(raw === undefined ? undefined : Number(raw));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

// How long a limit is, as the person reads it.
function limitText(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}`;
  if (ms % 1_000 === 0) return `${ms / 1_000} second${ms === 1_000 ? "" : "s"}`;
  return `${ms} ms`;
}

function stoppedCheckDetail(ms: number, rerun: "check" | "finalize"): string {
  return `the check command was stopped after ${limitText(ms)}, before it finished, so this is no verdict on the Unit's code; ` +
    `run ${rerun} again with --timeout-ms <milliseconds> to give it longer`;
}

// Every check runs the Construction Verification Command the person approved
// for this workflow, with or without Construction checkpoints; the person is
// asked once, through the consent procedure the refusal names.
function swarmCheckCommand(projectDir: string, supplied: string | undefined, action: string): { command: string; sha256?: string } {
  if (!existsSync(stateFilePath(projectDir))) {
    fail(`${action} needs an active workflow: it runs only the Construction Verification Command the person approved for it.`);
  }
  const state = readStateFile(projectDir);
  const authorization = authorizedVerificationCommand(projectDir, state);
  if (!authorization) {
    const elsewhere = authorizedVerificationCommand(projectDir, state, undefined, "elsewhere")?.command;
    fail(`${action} requires an authorized Construction Verification Command. ` +
      verificationCommandRecovery(undefined, undefined, undefined, elsewhere));
  }
  if (supplied !== undefined) {
    let digest: string;
    try {
      digest = verificationCommandDetails(supplied).sha256;
    } catch (error) {
      fail(`${error instanceof Error ? error.message : String(error)} ${verificationCommandRecovery()}`);
    }
    if (digest !== authorization.sha256) {
      fail(`--check-cmd does not match the authorized Construction Verification Command. Omit --check-cmd to use it, or authorize the replacement with set-construction-verification-command. ${verificationCommandRecovery()}`);
    }
  }
  return authorization;
}

// Anti-tamper, re-derived from the worktree's own HEAD (stateless): the
// protected file's pristine bytes are its content at HEAD, so an uncommitted
// worker edit shows as a working-tree change. `git diff --quiet HEAD -- <path>`
// exits 0 when unchanged, 1 when changed; any other status (e.g. 128 - invalid
// HEAD) is not a confirmed tamper, so only status 1 trips the guard.
function fileTampered(cwd: string, relPath: string): boolean {
  const result = spawnSync("git", ["diff", "--quiet", "HEAD", "--", relPath], {
    cwd,
    encoding: "utf-8",
    timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  return result.status === 1;
}

interface Verdict {
  exists: boolean;
  converged: boolean;
  tampered: boolean;
  /** The limit the check command was stopped at, before it finished. */
  timedOutMs?: number;
  confineError?: string;
  /** Under relaxed or off a changed protected test file is said, not refused. */
  tamperNotice?: string;
}

function requiresCodeGenerationApproval(state: string): boolean {
  return getField(state, "Current Stage")?.trim().toLowerCase().replace(/\s+/g, "-") === "code-generation" &&
    (getField(state, "Construction Autonomy Mode")?.trim() === "autonomous" ||
      getField(state, "Construction Checkpoints")?.trim() === "enabled" ||
      getField(state, "Construction Execution")?.trim() === "swarm");
}

// Compute a unit's stateless verdict using its selected intent's worktree so
// check and finalize agree without sharing state.
function verdictFor(
  unit: string,
  projectDir: string,
  identity: BoltIdentity,
  checkCmd: string,
  testFile?: string,
  showOutput = false,
  timeoutMs = EXTENDED_SUBPROCESS_TIMEOUT_MS,
): Verdict {
  const wt = identity.dir;
  if (!existsSync(wt)) {
    return { exists: false, converged: false, tampered: false };
  }
  // A project check is executable code. Verify the prepared worker's approval
  // before running it, then retain the later post-check footprint validation.
  let parentState = "";
  let childState = "";
  try { parentState = readStateFile(projectDir); } catch { /* Legacy stateless checks have no workflow. */ }
  try { childState = readStateFile(wt); } catch { /* Missing authority is refused below for protected work. */ }
  if (requiresCodeGenerationApproval(parentState) || requiresCodeGenerationApproval(childState)) {
    try {
      if (readCodeGenerationWorktreeSourceBaseline(wt, unit) === null) {
        throw new Error("the worker has no current delegated Plan Approval");
      }
    } catch (error) {
      return {
        exists: true, converged: false, tampered: false,
        confineError: `Worktree Plan Approval is required before running the check: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const { converged, timedOut } = checkConverged(wt, checkCmd, showOutput, timeoutMs);
  let tampered = false;
  let confineError: string | undefined;
  let tamperNotice: string | undefined;
  if (testFile) {
    // Confine the path inside the unit's worktree — a `../` escape would point
    // the guard at a file the worker never touched and silently DISABLE it, so
    // reject it as a configuration error rather than ship a false "untampered".
    const candidate = resolve(wt, testFile);
    const root = resolve(wt) + sep;
    if (!candidate.startsWith(root)) {
      confineError = `--test-file resolves outside the unit worktree: ${testFile}`;
    } else {
      tampered = fileTampered(wt, testFile);
      if (tampered && guardPolicyAcceptsChanges(projectDir)) {
        tampered = false;
        tamperNotice = `Unit ${unit} changed its protected test file ${renderChangedPaths([testFile])}; its check passed with that change.`;
      }
    }
  }
  // A passing check over a change that would not land is no convergence: say
  // so now, while the worktree can still keep it. Finalize runs this before it
  // writes the Source Commit, so the refusal there is this one too.
  if (converged && confineError === undefined) {
    // Against the commit the Unit started from, so a change it committed there
    // (which would land unreviewed) stops the same way as one it did not.
    const start = unitStartCommit(projectDir, wt, unitLandingBranch(projectDir, unit));
    const stage = getField(childState || parentState, "Current Stage")?.trim() ?? "";
    const manifest = stage === "" ? null : readUnitSourceManifest(wt, stage, unit, { worktreeRelative: true });
    const dropped = sourceBoundaryDroppedTrackedPaths(wt, start,
      manifest?.ok ? { claims: manifest.claims, prefixes: manifest.prefixes } : null, true);
    if ("error" in dropped) confineError = droppedTrackedPathsUnknown(wt, dropped.error);
    else if (dropped.paths.length > 0) {
      confineError = droppedTrackedPathsMessage(wt, dropped.paths, start, "the check and the review again, then finalize");
    }
  }
  return {
    exists: true, converged, tampered, confineError,
    ...(timedOut ? { timedOutMs: timeoutMs } : {}),
    ...(tamperNotice ? { tamperNotice } : {}),
  };
}

interface ReviewerRequirement {
  stage: string;
  reviewer: string | null;
  reviewClass: "adversarial" | "advisory";
  maxIterations: number;
  error?: string;
}

function reviewerRequirement(projectDir: string): ReviewerRequirement {
  try {
    const stage = getField(readStateFile(projectDir), "Current Stage")?.trim() ?? "";
    if (!stage) {
      return {
        stage: "",
        reviewer: null,
        reviewClass: "adversarial",
        maxIterations: 2,
        error: "cannot resolve reviewer requirement: Current Stage is empty",
      };
    }
    const definition = resolveStage(stage);
    if (!definition) {
      return {
        stage,
        reviewer: null,
        reviewClass: "adversarial",
        maxIterations: 2,
        error: `cannot resolve reviewer requirement: stage "${stage}" is absent from the stage graph`,
      };
    }
    const reviewClass = definition.review_class ?? "adversarial";
    return {
      stage,
      reviewer: definition.reviewer?.trim() || null,
      reviewClass,
      maxIterations:
        reviewClass === "advisory"
          ? 1
          : definition.reviewer_max_iterations ?? 2,
    };
  } catch (e) {
    return {
      stage: "",
      reviewer: null,
      reviewClass: "adversarial",
      maxIterations: 2,
      error: `cannot resolve reviewer requirement: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

// A claimed autonomous unit must prove its configured review happened inside
// this Bolt attempt. BOLT_STARTED is a stronger floor than STAGE_STARTED here:
// it excludes a matching receipt inherited from main when prepare forked the
// worktree, while preserving a receipt across a merge retry on that worktree.
function reviewerReceiptError(
  projectDir: string,
  unit: string,
  identity: BoltIdentity,
  stage: string,
  reviewer: string,
  reviewClass: "adversarial" | "advisory",
  maxIterations: number,
): ReceiptCheck {
  const boltSlug = identity.slug;
  const wt = identity.dir;
  const creationRows = readAuditShardEvents(projectDir)
    .filter(
      (row) =>
        row.event === "WORKTREE_CREATED" &&
        auditBlockField(row.block, "Bolt slug") === boltSlug &&
        (
          auditBlockField(row.block, "Worktree path") !== null &&
          resolveAuditWorktreePath(
            projectDir,
            auditBlockField(row.block, "Worktree path") as string,
          ) === wt
        ),
    )
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      if (a.shard === b.shard) return a.pos - b.pos;
      return a.shard < b.shard ? -1 : 1;
    });
  const creationBlock = creationRows.at(-1)?.block ?? null;
  const creationBaseCommit = creationBlock === null
    ? null
    : auditBlockField(creationBlock, "Base commit");
  const creationBaseListing = creationBlock === null
    ? null
    : auditBlockField(creationBlock, "Base Source Listing");
  const creationModern = creationBaseCommit !== null || creationBaseListing !== null;

  const reviewAttempt = worktreeReviewAttemptProjection(
    wt,
    readAuditShardEvents(wt),
    {
      boltSlug,
      unit,
      stage,
      reviewer,
      reviewClass,
      maxIterations,
    },
  );
  if (reviewAttempt.boltStart === null) {
    return {
      error: `claimed converged but worktree audit has no BOLT_STARTED boundary for unit "${unit}"`,
    };
  }

  const boltStartBlock = reviewAttempt.boltStart.block;
  const baseCommit = auditBlockField(boltStartBlock, "Base commit");
  const baseSourceListing = auditBlockField(boltStartBlock, "Base Source Listing");
  if (
    creationModern &&
    (baseCommit !== creationBaseCommit || baseSourceListing !== creationBaseListing)
  ) {
    return {
      error: `claimed converged but modern WORKTREE_CREATED attestation was not propagated to BOLT_STARTED for unit "${unit}"`,
    };
  }
  let verifiedBaseListing: Map<string, string> | null = null;
  if (baseCommit !== null) {
    const metaPath = join(wt, ".aidlc", "worktree-meta.json");
    let meta: unknown;
    try {
      meta = JSON.parse(readFileSync(metaPath, "utf-8"));
    } catch {
      return { error: `claimed converged but worktree base-commit metadata is missing or malformed for unit "${unit}"` };
    }
    if (
      typeof meta !== "object" || meta === null || Array.isArray(meta) ||
      (meta as Record<string, unknown>).baseCommit !== baseCommit ||
      baseSourceListing === null ||
      (meta as Record<string, unknown>).baseSourceListing !== baseSourceListing
    ) {
      return { error: `claimed converged but worktree Base commit/source listing does not match its BOLT_STARTED attestation for unit "${unit}"` };
    }
    const listingPath = join(wt, ".aidlc", "base-source-listing.tsv");
    let serialized: string;
    try {
      serialized = readFileSync(listingPath, "utf-8");
    } catch {
      return { error: `claimed converged but worktree base source listing is missing for unit "${unit}"` };
    }
    if (`sha256:${sourceListingSha256(serialized)}` !== baseSourceListing) {
      return { error: `claimed converged but worktree base source listing hash does not match for unit "${unit}"` };
    }
    verifiedBaseListing = parseSourceListing(serialized);
    if (verifiedBaseListing === null) {
      return { error: `claimed converged but worktree base source listing is malformed for unit "${unit}"` };
    }
  }

  const latestTerminal =
    reviewAttempt.terminal === null
      ? null
      : {
          block: reviewAttempt.terminal.event.block,
          binding: reviewAttempt.terminal.binding,
        };

  if (latestTerminal === null) {
    return {
      error:
        `claimed converged but no terminal REVIEW_COMPLETED for stage "${stage}", ` +
        `unit "${unit}", reviewer "${reviewer}" exists after this Bolt started`,
    };
  }

  const definition = resolveStage(stage);
  const accepted: AcceptedChange[] = [];
  let manifestKept = false;
  // Under relaxed or off, what changed after a real review is kept and said
  // once; under strict the Unit goes back for a fresh review.
  const acceptsChanges = guardPolicyAcceptsChanges(projectDir);
  const recordedArtifactFp = auditBlockField(latestTerminal.block, "Artifact Fingerprint");
  const currentArtifactFp = definition
    ? reviewArtifactFingerprint(wt, definition, unit, {
        requireRequiredArtifacts: true,
      })
    : null;
  if (
    recordedArtifactFp === null ||
    !/^sha256:[0-9a-f]{64}$/.test(recordedArtifactFp) ||
    currentArtifactFp === null
  ) {
    return {
      error:
        `claimed converged but no terminal REVIEW_COMPLETED for stage "${stage}", ` +
        `unit "${unit}", reviewer "${reviewer}" with a current artifact fingerprint exists after this Bolt started`,
    };
  }
  const documents = `${definition?.name ?? stage} documents`;
  // A receipt taken over raw line endings binds what it reviewed in its current form.
  let artifactFingerprint = currentFingerprintForm(recordedArtifactFp) ?? recordedArtifactFp;
  if (artifactFingerprint !== currentArtifactFp) {
    if (!acceptsChanges) {
      return {
        error:
          `claimed converged but unit "${unit}"'s ${documents} changed after its review; ` +
          `re-invoke the reviewer against the current documents and record a fresh verdict before finalizing`,
      };
    }
    accepted.push({
      checkpoint: "review-receipt", stage, unit, changed: null,
      recorded: recordedArtifactFp, current: currentArtifactFp,
      notice: `The ${unitPlainName(unit)} Unit's ${documents} changed after it was reviewed. Kept them.`,
    });
    artifactFingerprint = currentArtifactFp;
  }
  const keptOnly = (): ReceiptCheck => ({
    error: null, artifactFingerprint, ...(accepted.length > 0 ? { accepted } : {}),
  });

  if (!definition?.workspace_requires) {
    return keptOnly();
  }
  const recordedSourceFp = auditBlockField(latestTerminal.block, "Source Fingerprint");
  if (process.env.AIDLC_SKIP_SOURCE_FRESHNESS === "1") {
    return keptOnly();
  }
  if (recordedSourceFp === null) {
    if (baseCommit === null) {
      return keptOnly();
    }
    return {
      error:
        `claimed converged but modern worktree unit "${unit}" has no Source Fingerprint; ` +
        `re-run the reviewer in the worktree and record a fresh verdict before finalizing`,
    };
  }
  const currentSource = workspaceSourceState(wt);
  const currentSourceFp = currentSource?.fingerprint ?? null;
  const sourceChanged = recordedSourceFp !== UNBINDABLE_FINGERPRINT && currentSourceFp !== null &&
    !sameWorkspaceSource(recordedSourceFp, currentSourceFp);
  // Under every policy, a move only in files Git ignores and HEAD does not
  // track since the listing the review's request kept is no change: the review
  // stands as it was, and nothing is said.
  const ignoredOnly = sourceChanged && currentSource !== null &&
    !reviewedSourceMoved(wt, stage, readWorkspaceSourceSnapshot(wt, stage, recordedSourceFp), currentSource).moved;
  if (
    recordedSourceFp === UNBINDABLE_FINGERPRINT ||
    currentSourceFp === null ||
    (sourceChanged && !acceptsChanges && !ignoredOnly)
  ) {
    return {
      error:
        `claimed converged but the reviewed source no longer matches its worktree's ` +
        `fingerprint for stage "${stage}", unit "${unit}" (source-fingerprint mismatch); ` +
        `re-invoke the reviewer against the current worktree source and record a fresh ` +
        `verdict before finalizing`,
    };
  }
  // The kept code is what finalize binds and lands.
  let sourceFingerprint = recordedSourceFp;
  if (sourceChanged && !ignoredOnly) {
    accepted.push({
      checkpoint: "review-receipt", stage, unit, changed: null,
      recorded: recordedSourceFp, current: currentSourceFp,
      notice: `The ${unitPlainName(unit)} Unit's code changed after it was reviewed. Kept the change.`,
    });
    sourceFingerprint = currentSourceFp;
  }

  // Pre-upgrade worktrees have no attested base commit and retain migration
  // fail-open behavior. Modern worktrees must validate the exact unit binding
  // that the reviewer saw before trusting its claims for footprint coverage.
  let unitSourceFingerprint: string | undefined;
  if (baseCommit !== null) {
    const recordedUnitFp = auditBlockField(latestTerminal.block, "Unit Source Fingerprint");
    const bindingBypass =
      auditBlockField(latestTerminal.block, "Unit Source Binding Bypass") ===
      "true";
    if (bindingBypass || recordedUnitFp === null || recordedUnitFp === UNBINDABLE_FINGERPRINT) {
      return {
        error:
          `claimed converged but unit "${unit}" has no verifiable modern Unit Source Fingerprint; ` +
          `re-run the reviewer in the worktree and record a fresh verdict before finalizing`,
      };
    }
    unitSourceFingerprint = recordedUnitFp;
    const manifest = readUnitSourceManifest(wt, stage, unit, {
      worktreeRelative: true,
    });
    const snapshot = readUnitSourceSnapshot(wt, stage, unit, recordedUnitFp);
    // Under relaxed or off the review stands when the Unit's manifest changed
    // after it or its review copy is not on this machine; the change is kept.
    if (
      acceptsChanges && manifest.ok &&
      (snapshot === null || currentFingerprintForm(snapshot.manifestSha256) !== manifest.rawBytesSha256)
    ) {
      manifestKept = true;
      accepted.push({
        checkpoint: "review-receipt", stage, unit, changed: null,
        recorded: snapshot?.manifestSha256 ?? recordedUnitFp, current: manifest.rawBytesSha256,
        notice: `The ${unitPlainName(unit)} Unit's list of files changed after it was reviewed. Kept the review.`,
      });
    } else if (
      !manifest.ok ||
      snapshot === null ||
      currentFingerprintForm(snapshot.manifestSha256) !== manifest.rawBytesSha256
    ) {
      return {
        error:
          `claimed converged but unit "${unit}"'s reviewed source manifest binding is missing, ` +
          `corrupt, or no longer matches its review; re-run the reviewer in the worktree and ` +
          `record a fresh verdict before finalizing`,
      };
    }
    const reviewedClaims: SourceClaimModel = {
      claims: manifest.claims,
      prefixes: manifest.prefixes,
    };
    const idx = join(tmpdir(), `aidlc-swarm-footprint-${process.pid}-${randomUUID().slice(0, 8)}`);
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    const git = (args: string[]) => spawnSync("git", ["-C", wt, ...args], {
      env,
      encoding: "utf-8",
      maxBuffer: 512 * 1024 * 1024,
    });
    try {
      if (git(["read-tree", "HEAD"]).status !== 0 || git(["add", "-A"]).status !== 0) {
        return { error: `claimed converged but the worktree footprint could not be computed for unit "${unit}"` };
      }
      if (shapeSourceSnapshotIndex(wt, idx, true) === null) {
        return {
          error:
            `claimed converged but the reviewed source boundary could not be applied to unit "${unit}"'s footprint`,
        };
      }
      const tree = git(["write-tree"]);
      if (tree.status !== 0 || !tree.stdout.trim()) return { error: `claimed converged but the worktree footprint tree could not be written for unit "${unit}"` };
      const diff = git([
        "diff",
        "--raw",
        "-z",
        "--no-renames",
        baseCommit,
        tree.stdout.trim(),
      ]);
      if (diff.status !== 0) return { error: `claimed converged but the worktree footprint could not be compared for unit "${unit}"` };
      // A file the source walk excludes by name (a stray .DS_Store, a coverage
      // database) is not a write the Unit has to claim.
      const excludedByName = new Set(sourceRawDiffNameExcludedPaths(diff.stdout));
      const outside = new Set(
        diff.stdout
          .split("\0")
          .filter((token, index) => index % 2 === 1 && token.length > 0 && !excludedByName.has(token)),
      );
      const currentListing = workspaceSourceListing(wt);
      if (verifiedBaseListing === null || currentListing === null) {
        return { error: `claimed converged but raw-aware worktree footprint evidence is unavailable for unit "${unit}"` };
      }
      verifiedBaseListing = recordedSourceListingUnderCurrentBoundary(verifiedBaseListing, currentListing);
      // A verified approval transfer may have fast-forwarded this preserved
      // worktree to the already-approved parent source. Those pre-existing
      // paths are the execution baseline, not new writes by this Unit.
      let delegatedBaseline: ReturnType<typeof readCodeGenerationWorktreeSourceBaseline> = null;
      try {
        if (stage === "code-generation") delegatedBaseline = readCodeGenerationWorktreeSourceBaseline(wt, unit);
      } catch (error) {
        return { error: `worktree Plan Approval is no longer current: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (delegatedBaseline !== null) {
        delegatedBaseline = recordedSourceListingUnderCurrentBoundary(delegatedBaseline, currentListing);
        verifiedBaseListing = delegatedBaseline;
        for (const path of outside) {
          if (sourceListingEntriesEqual(currentListing.get(`\0${path}`), delegatedBaseline.get(`\0${path}`))) {
            outside.delete(path);
          }
        }
      }
      for (const [path, oid] of verifiedBaseListing) {
        if (!sourceListingEntriesEqual(currentListing.get(path), oid)) {
          outside.add(path.slice(path.indexOf("\0") + 1));
        }
      }
      for (const path of currentListing.keys()) {
        if (!verifiedBaseListing.has(path)) outside.add(path.slice(path.indexOf("\0") + 1));
      }
      // A file Git ignores, HEAD does not track and no registry names (a test
      // run's output) rides no Source Commit and is no write a Unit could claim;
      // whatever the Source Commit does change against the base is still named.
      const committed = new Set(diff.stdout.split("\0").filter((token, index) => index % 2 === 1 && token.length > 0));
      const ignored = unclaimableIgnoredSourceKeys(wt, [...outside].filter((path) => !committed.has(path)).map((path) => `\0${path}`), false);
      const outsideClaims = [...outside]
        .filter((path) => !ignored.has(`\0${path}`) && !sourceClaimCovers(`\0${path}`, reviewedClaims));
      if (outsideClaims.length > 0 && acceptsChanges) {
        // Under relaxed or off the files stay and merge; they are named once.
        accepted.push({
          checkpoint: "review-receipt", stage, unit, changed: outsideClaims.sort(),
          recorded: recordedUnitFp,
          current: `sha256:${createHash("sha256").update(outsideClaims.join("\n")).digest("hex")}`,
          notice: `The ${unitPlainName(unit)} Unit also changed ${renderChangedPaths(outsideClaims)} outside its planned files. Kept them.`,
        });
      } else if (outsideClaims.length > 0) {
        const rendered = outsideClaims.slice(0, 10).join(", ") +
          (outsideClaims.length > 10 ? ` … and ${outsideClaims.length - 10} more` : "");
        return {
          error:
            `claimed converged but the worktree wrote application-source paths outside unit "${unit}"'s ` +
            `source manifest (${rendered}); update ${toPosix(join(codeGenerationRecordDir(wt, unit), "source-manifest.json"))}, ` +
            `re-run the reviewer in the worktree, and record a fresh verdict before finalizing`,
        };
      }
    } finally {
      rmSync(idx, { force: true });
    }
  }
  return {
    error: null,
    artifactFingerprint,
    sourceFingerprint,
    ...(ignoredOnly ? { checkedSourceFingerprint: currentSourceFp } : {}),
    unitSourceFingerprint,
    ...(accepted.length > 0 ? { accepted } : {}),
    ...(manifestKept ? { manifestKept } : {}),
  };
}

function captureReviewedRecordSnapshot(
  projectDir: string,
  identity: BoltIdentity,
  unit: string,
  stage: NonNullable<ReturnType<typeof resolveStage>>,
  receipt: ReceiptCheck,
): { snapshot?: ReviewedRecordSnapshot; error?: string } {
  const wt = identity.dir;
  const artifacts = reviewArtifactBytesSnapshot(wt, stage, unit, {
    requireRequiredArtifacts: true,
    captureBytes: true,
  });
  if (artifacts === null) {
    return { error: `cannot snapshot required record artifacts for unit "${unit}"` };
  }
  if (
    receipt.artifactFingerprint !== undefined &&
    artifacts.fingerprint !== receipt.artifactFingerprint
  ) {
    return {
      error:
        `record artifacts changed while finalizing unit "${unit}"; ` +
        `re-run the reviewer against the current artifacts`,
    };
  }

  const entries: ReviewedRecordSnapshotEntry[] = [];
  for (const artifact of artifacts.entries) {
    if (artifact.state === "not-file") {
      return {
        error:
          `record artifact ${artifact.logicalPath} for unit "${unit}" is not a regular file`,
      };
    }
    if (artifact.state === "file" && artifact.bytes === undefined) {
      return {
        error: `cannot capture record artifact ${artifact.logicalPath} for unit "${unit}"`,
      };
    }
    entries.push({
      logicalPath: artifact.logicalPath,
      bytes: artifact.state === "file" ? artifact.bytes! : null,
    });
  }

  if (receipt.unitSourceFingerprint !== undefined) {
    const wtRecord = recordDir(wt);
    if (wtRecord === null) {
      return { error: `cannot resolve reviewed source evidence for unit "${unit}"` };
    }
    const manifest = readUnitSourceManifest(wt, stage.slug, unit, {
      worktreeRelative: true,
    });
    const snapshot = readUnitSourceSnapshot(
      wt,
      stage.slug,
      unit,
      receipt.unitSourceFingerprint,
    );
    // A manifest change kept at the receipt check lands as it is now, beside
    // the evidence of what was reviewed.
    if (
      !manifest.ok ||
      (!receipt.manifestKept && (snapshot === null || currentFingerprintForm(snapshot.manifestSha256) !== manifest.rawBytesSha256))
    ) {
      return {
        error:
          `reviewed source evidence changed while finalizing unit "${unit}"; ` +
          `re-run the reviewer`,
      };
    }

    const manifestPath = join(
      wtRecord,
      "construction",
      unit,
      stage.slug,
      "source-manifest.json",
    );
    let manifestBytes: Buffer;
    try {
      manifestBytes = readRegularFileNoFollowOrThrow(
        assertNoSymlinkInChainOrThrow(
          realpathSync(wt),
          relative(wt, manifestPath),
        ),
        `source manifest for unit ${unit}`,
      );
    } catch {
      return { error: `cannot capture reviewed source evidence for unit "${unit}"` };
    }
    if (committedTextSha256(manifestBytes) !== manifest.rawBytesSha256) {
      return {
        error:
          `reviewed source evidence changed while finalizing unit "${unit}"; ` +
          `re-run the reviewer`,
      };
    }
    // The committed reviewed-listing evidence must travel with the manifest: the
    // manifest alone lands a claim whose content nothing can verify, so the unit
    // would resolve `unverifiable` on main (aidlc-attest.ts) even though it was
    // reviewed. Its sha256 IS the receipt's Unit Source Fingerprint.
    const hex = /^sha256:([0-9a-f]{64})$/.exec(receipt.unitSourceFingerprint)?.[1];
    if (hex === undefined) {
      return { error: `unit "${unit}" carries a malformed Unit Source Fingerprint` };
    }
    const evidenceLogicalPath =
      `construction/${unit}/${stage.slug}/reviewed-source-${hex.slice(0, 12)}.tsv`;
    const evidencePath = reviewedSourceEvidencePath(
      wtRecord,
      unit,
      stage.slug,
      hex.slice(0, 12),
    );
    let evidenceBytes: Buffer;
    try {
      evidenceBytes = readRegularFileNoFollowOrThrow(
        assertNoSymlinkInChainOrThrow(
          realpathSync(wt),
          relative(wt, evidencePath),
        ),
        `reviewed source evidence for unit ${unit}`,
      );
    } catch {
      try {
        lstatSync(evidencePath);
        return {
          error:
            `reviewed source evidence changed while finalizing unit "${unit}"; ` +
            `re-run the reviewer`,
        };
      } catch {
        // Reviews completed before committed evidence was introduced still
        // retain these exact, receipt-bound bytes in .aidlc-engine/source-review.
        // Promote them into the transferred snapshot so an in-flight swarm can
        // finish after upgrading without weakening the new provenance record.
        if (snapshot === null) {
          return { error: `cannot capture reviewed source evidence for unit "${unit}"` };
        }
        evidenceBytes = Buffer.from(snapshot.serialized, "utf-8");
      }
    }
    // A checkout with CRLF line endings holds the same evidence.
    if (
      createHash("sha256").update(evidenceBytes).digest("hex") !== hex &&
      committedTextSha256(evidenceBytes) !== hex
    ) {
      return {
        error:
          `reviewed source evidence changed while finalizing unit "${unit}"; ` +
          `re-run the reviewer`,
      };
    }
    entries.push(
      {
        logicalPath:
          `construction/${unit}/${stage.slug}/source-manifest.json`,
        bytes: manifestBytes,
      },
      { logicalPath: evidenceLogicalPath, bytes: evidenceBytes },
    );
  }

  const edits = workerRecordEdits(projectDir, wt, stage.slug);
  if (edits === null) {
    return { error: `cannot read the record edits unit "${unit}" made outside its stage folder` };
  }
  return { snapshot: { entries, edits, stageFolder: `construction/${unit}/${stage.slug}` } };
}

// The intent's records a side-by-side Unit carries, by path in the record (a
// folder asked with a trailing slash): all but the state and the audit, which
// have their own merges, the runtime graph and `.aidlc-*` files, which are the
// engine's own, and every Unit's own folder for the stage, which lands through
// its snapshot. Prepare copies these into a new Unit folder, and finalize
// brings the Unit's edits to them home.
function unitCarriesRecord(path: string, stageSlug: string): boolean {
  const segments = path.split("/");
  return !(
    path === "aidlc-state.md" || path === "runtime-graph.json" || segments[0] === "audit" ||
    segments.some((segment) => segment.startsWith(".aidlc-")) ||
    (segments[0] === "construction" && segments.length > 3 && segments[2] === stageSlug)
  );
}

/** The regular files under `root` a Unit carries, by posix path; a link is never followed. */
function carriedRecordFiles(root: string, stageSlug: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory() && unitCarriesRecord(`${path}/`, stageSlug)) walk(join(dir, entry.name), `${path}/`);
      else if (entry.isFile() && unitCarriesRecord(path, stageSlug)) found.push(path);
    }
  };
  walk(root, "");
  return found;
}

const UNIT_START_RECORDS = "unit-start-records.json";

// A new Unit folder holds the records as last committed, or none in a
// workspace of several repositories, while a team may leave them uncommitted.
// So the folder gets the intent's records as the project has them: each that
// differs is written, or taken out where the project has none. What the Unit
// started with for those is kept in its record's engine folder, written last
// so a failed copy leaves none, and finalize measures the Unit's edits to them
// from there. A link, a folder or a file either side cannot read stays as it
// is. Nothing is copied unless the folder's record is the one finalize reads.
function copyIntentRecords(projectDir: string, selection: WorkflowSelection, wt: string, stageSlug: string): void {
  const intent = selection.intent ?? undefined;
  const from = recordDir(projectDir, intent, selection.space);
  const prefix = relativeRecordDir(projectDir, intent, selection.space);
  const to = recordDir(wt);
  if (from === null || prefix === null || to === null || resolve(to) !== resolve(wt, ...prefix.split("/"))) return;
  if (!existsSync(from) || !existsSync(to)) return;
  const fromAnchor = realpathSync(from);
  const toAnchor = realpathSync(to);
  const started: Record<string, string | null> = {};
  const paths = new Set([...carriedRecordFiles(from, stageSlug), ...carriedRecordFiles(to, stageSlug)]);
  for (const path of [...paths].sort()) {
    let project: Buffer | null;
    let target: string;
    let unit: Buffer | null;
    try {
      project = presentRecordBytes(assertNoSymlinkInChainOrThrow(fromAnchor, path), path);
      target = assertNoSymlinkInChainOrThrow(toAnchor, path);
      unit = presentRecordBytes(target, path);
    } catch {
      continue;
    }
    if (sameRecordBytes(project, unit)) continue;
    if (process.env.AIDLC_TEST === "1" && process.env.AIDLC_TEST_RECORD_COPY_FAIL === path) {
      throw new Error(`injected copy failure for ${path}`);
    }
    if (project === null) {
      rmSync(target, { force: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeBufferAtomic(target, project);
    }
    started[path] = project === null ? null : project.toString("base64");
  }
  if (Object.keys(started).length === 0) return;
  const startFile = assertNoSymlinkInChainOrThrow(toAnchor, `${ENGINE_DIR}/${UNIT_START_RECORDS}`);
  mkdirSync(dirname(startFile), { recursive: true });
  writeBufferAtomic(startFile, Buffer.from(`${JSON.stringify({ version: 1, records: started })}\n`, "utf-8"));
}

/** What the Unit started with for the records prepare copied, by path; none when nothing was copied. */
function unitStartRecords(anchor: string): Map<string, Buffer | null> {
  const started = new Map<string, Buffer | null>();
  try {
    const path = assertNoSymlinkInChainOrThrow(anchor, `${ENGINE_DIR}/${UNIT_START_RECORDS}`);
    const parsed = JSON.parse(readRegularFileNoFollowOrThrow(path, "unit start records").toString("utf-8")) as {
      version?: unknown;
      records?: Record<string, unknown>;
    };
    if (parsed.version !== 1 || typeof parsed.records !== "object" || parsed.records === null) return started;
    for (const [logicalPath, bytes] of Object.entries(parsed.records)) {
      if (bytes === null || typeof bytes === "string") {
        started.set(logicalPath, bytes === null ? null : Buffer.from(bytes, "base64"));
      }
    }
  } catch {
    // Nothing copied, or a file nobody can read: the Unit's edits are measured from git.
  }
  return started;
}

// The worker's edits to the rest of the intent's record, which an inline build
// of the same plan would have made on main. Git says what changed, ignored
// records included (a team may ignore its records), against the commit the
// Unit and the project share: prepare's approval transfer may fast-forward a
// kept worktree past its recorded base commit, and counting the project's own
// commits as the Unit's would clash where git merges cleanly. The recorded base
// stands in where the project checkout is not the Unit's repository (a
// workspace of several repositories). A record prepare copied into the folder
// is measured from what the Unit started with instead.
function workerRecordEdits(projectDir: string, wt: string, stageSlug: string): RecordEdit[] | null {
  const record = recordDir(wt);
  if (record === null || !existsSync(record)) return [];
  const git = (args: string[]) => spawnSync("git", ["-C", record, ...args], { maxBuffer: 512 * 1024 * 1024 });
  const projectHead = spawnSync("git", ["-C", projectDir, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf-8" });
  const shared = projectHead.status === 0 ? git(["merge-base", "HEAD", projectHead.stdout.trim()]) : null;
  const base = shared?.status === 0 ? shared.stdout.toString().trim() : boltWorktreeBaseCommit(wt);
  if (!base) return [];
  const changed = git(["diff", "--name-only", "-z", "--no-renames", "--relative", base, "--", "."]);
  const added = git(["ls-files", "-z", "--others", "--", "."]);
  if (changed.status !== 0 || added.status !== 0) return null;
  const anchor = realpathSync(record);
  const started = unitStartRecords(anchor);
  const paths = new Set([
    ...`${changed.stdout.toString()}\0${added.stdout.toString()}`.split("\0").filter(Boolean),
    ...started.keys(),
  ]);
  const edits: RecordEdit[] = [];
  for (const path of [...paths].sort()) {
    if (!unitCarriesRecord(path, stageSlug)) continue;
    let baseBytes = started.get(path) ?? null;
    if (!started.has(path)) {
      // As a checkout writes it, so a CRLF checkout compares and merges as on
      // disk; none when the base has no file there (nothing, a folder, or a file
      // git cannot show).
      const kind = git(["cat-file", "-t", `${base}:./${path}`]);
      const shown = kind.status === 0 && kind.stdout.toString().trim() === "blob"
        ? git(["cat-file", "--filters", `${base}:./${path}`])
        : null;
      baseBytes = shown?.status === 0 ? shown.stdout : null;
    }
    let unitBytes: Buffer | null;
    try {
      unitBytes = presentRecordBytes(assertNoSymlinkInChainOrThrow(anchor, path), path);
    } catch {
      continue; // A link, a folder or a file that cannot be read is no edit to carry.
    }
    if (sameRecordBytes(baseBytes, unitBytes)) continue;
    edits.push({ logicalPath: path, base: baseBytes, unit: unitBytes });
  }
  return edits;
}

/** The file's bytes, null when nothing is there; throws when it is not a regular file. */
function presentRecordBytes(path: string, logicalPath: string): Buffer | null {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return readRegularFileNoFollowOrThrow(path, `record file ${logicalPath}`);
}

function sameRecordBytes(left: Buffer | null, right: Buffer | null): boolean {
  return left === null ? right === null : right !== null && left.equals(right);
}

// The project's copy with the Unit's edit merged in, line by line as git
// merges: "same" when it already holds the Unit's version, null to remove it,
// undefined when the two clash.
function mergedRecord(edit: RecordEdit, current: Buffer | null): Buffer | null | "same" | undefined {
  if (sameRecordBytes(current, edit.unit)) return "same";
  if (sameRecordBytes(current, edit.base)) return edit.unit;
  if (current === null || edit.unit === null) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "aidlc-record-merge-"));
  try {
    const [ours, base, theirs] = ["project", "base", "unit"].map((name) => join(dir, name));
    writeFileSync(ours, current);
    writeFileSync(base, edit.base ?? Buffer.alloc(0));
    writeFileSync(theirs, edit.unit);
    const merged = spawnSync("git", ["merge-file", "-p", ours, base, theirs], { maxBuffer: 512 * 1024 * 1024 });
    return merged.status === 0 ? merged.stdout : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Lands the snapshot in the main record as one transaction and returns null, or
// what failed. A worker's edit that cannot be merged leaves the project's copy as
// it is, saves the Unit's version in its stage folder and adds a line for the
// person to `notices`; that is not a failure.
function mergeReviewedRecordSnapshot(
  projectDir: string,
  unit: string,
  snapshot: ReviewedRecordSnapshot,
  notices: string[],
): string | null {
  const record = recordDir(projectDir);
  if (record === null) return `cannot resolve the main record directory for unit "${unit}"`;
  let root: string;
  try {
    root = assertNoSymlinkInChainOrThrow(
      realpathSync(projectDir),
      relative(projectDir, record),
    );
    if (!lstatSync(root).isDirectory()) {
      return `main record path is not a directory for unit "${unit}"`;
    }
  } catch (error) {
    return (
      `cannot validate the main record directory for unit "${unit}": ` +
      `${error instanceof Error ? error.message : String(error)}`
    );
  }

  const operations: Array<{
    target: string;
    logicalPath: string;
    next: Buffer | null;
    previous: Buffer | null;
  }> = [];
  for (const entry of snapshot.entries) {
    try {
      const target = assertNoSymlinkInChainOrThrow(root, entry.logicalPath);
      const previous = existsSync(target)
        ? readRegularFileNoFollowOrThrow(
            target,
            `existing record artifact ${entry.logicalPath}`,
          )
        : null;
      operations.push({
        target,
        logicalPath: entry.logicalPath,
        next: entry.bytes,
        previous,
      });
    } catch (error) {
      return (
        `record artifact preflight failed for ${entry.logicalPath}: ` +
        `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const shown = (logicalPath: string) => toPosix(relative(projectDir, join(record, logicalPath)));
  const lines: string[] = [];
  for (const edit of snapshot.edits) {
    let target: string | null;
    let current: Buffer | null = null;
    try {
      target = assertNoSymlinkInChainOrThrow(root, edit.logicalPath);
      current = presentRecordBytes(target, edit.logicalPath);
    } catch {
      target = null; // Not a plain file in the project: it stays as it is.
    }
    const merged = target === null ? undefined : mergedRecord(edit, current);
    if (merged === "same") continue;
    if (merged !== undefined) {
      operations.push({ target: target!, logicalPath: edit.logicalPath, next: merged, previous: current });
      continue;
    }
    if (edit.unit === null) {
      lines.push(
        `The ${unitPlainName(unit)} Unit removed ${shown(edit.logicalPath)}, but your project's copy differs ` +
          "from what the Unit started with, so it stays as it is.",
      );
      continue;
    }
    const savedPath = `${snapshot.stageFolder}/not-merged/${edit.logicalPath}`;
    try {
      const savedTarget = assertNoSymlinkInChainOrThrow(root, savedPath);
      operations.push({
        target: savedTarget,
        logicalPath: savedPath,
        next: edit.unit,
        previous: presentRecordBytes(savedTarget, savedPath),
      });
    } catch (error) {
      return (
        `record artifact preflight failed for ${savedPath}: ` +
        `${error instanceof Error ? error.message : String(error)}`
      );
    }
    lines.push(
      `The ${unitPlainName(unit)} Unit's version of ${shown(edit.logicalPath)} could not be merged into your ` +
        `project's copy, so your copy is unchanged; the Unit's version is saved at ${shown(savedPath)}.`,
    );
  }

  const applied: typeof operations = [];
  try {
    for (const operation of operations) {
      if (operation.next === null) {
        rmSync(operation.target, { force: true });
        applied.push(operation);
      } else {
        mkdirSync(dirname(operation.target), { recursive: true });
        writeBufferAtomic(operation.target, operation.next);
        applied.push(operation);
        if (
          process.env.AIDLC_TEST === "1" &&
          process.env.AIDLC_TEST_RECORD_VERIFY_FAIL === operation.logicalPath
        ) {
          throw new Error(
            `injected verification failure for ${operation.logicalPath}`,
          );
        }
        if (
          !readRegularFileNoFollowOrThrow(
            operation.target,
            `landed record artifact ${operation.logicalPath}`,
          ).equals(operation.next)
        ) {
          throw new Error(`verification failed for ${operation.logicalPath}`);
        }
      }
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const operation of [...applied].reverse()) {
      try {
        if (operation.previous === null) {
          rmSync(operation.target, { force: true });
        } else {
          mkdirSync(dirname(operation.target), { recursive: true });
          writeBufferAtomic(operation.target, operation.previous);
        }
      } catch (rollbackError) {
        rollbackErrors.push(
          `${operation.logicalPath}: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          }`,
        );
      }
    }
    return (
      `record artifact transaction failed for unit "${unit}": ` +
      `${error instanceof Error ? error.message : String(error)}` +
      (rollbackErrors.length > 0
        ? `; rollback failed for ${rollbackErrors.join(", ")}`
        : "")
    );
  }
  notices.push(...lines);
  return null;
}

function recoverableSubmoduleUrls(
  repoDir: string,
): Map<string, string> | null {
  const modulesPath = join(repoDir, ".gitmodules");
  if (!existsSync(modulesPath)) return new Map();
  const paths = spawnSync(
    "git",
    [
      "-C",
      repoDir,
      "config",
      "-f",
      ".gitmodules",
      "--get-regexp",
      "^submodule\\..*\\.path$",
    ],
    { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (paths.status === 1) return new Map();
  if (paths.status !== 0) return null;
  const recoverable = new Map<string, string>();
  for (const line of paths.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf(" ");
    if (separator <= 0) return null;
    const key = line.slice(0, separator);
    const path = line.slice(separator + 1).trim().replace(/\\/g, "/");
    if (!key.endsWith(".path") || !path) return null;
    const urlKey = `${key.slice(0, -".path".length)}.url`;
    const url = spawnSync(
      "git",
      ["-C", repoDir, "config", "-f", ".gitmodules", "--get", urlKey],
      { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024 },
    );
    if (url.status !== 0 || !url.stdout.trim()) continue;
    recoverable.set(path, url.stdout.trim());
  }
  return recoverable;
}

function configuredParentRemoteUrl(
  repoDir: string,
  budget: NewGitlinkRecoveryBudget,
): string | null {
  const branch = runNewGitlinkRecoveryGit(
    "parent-branch",
    ["-C", repoDir, "symbolic-ref", "--quiet", "--short", "HEAD"],
    budget,
  );
  if (branch === null) return null;
  if (branch.status === 0 && branch.stdout.trim()) {
    const remoteName = runNewGitlinkRecoveryGit(
      "parent-remote-name",
      [
        "-C",
        repoDir,
        "config",
        "--get",
        `branch.${branch.stdout.trim()}.remote`,
      ],
      budget,
    );
    if (remoteName === null) return null;
    if (
      remoteName.status === 0 &&
      remoteName.stdout.trim() &&
      remoteName.stdout.trim() !== "."
    ) {
      const remoteUrl = runNewGitlinkRecoveryGit(
        "parent-remote-url",
        [
          "-C",
          repoDir,
          "config",
          "--get",
          `remote.${remoteName.stdout.trim()}.url`,
        ],
        budget,
      );
      if (remoteUrl === null) return null;
      if (remoteUrl.status === 0 && remoteUrl.stdout.trim()) {
        return remoteUrl.stdout.trim();
      }
    }
  }
  const origin = runNewGitlinkRecoveryGit(
    "parent-origin",
    ["-C", repoDir, "config", "--get", "remote.origin.url"],
    budget,
  );
  return origin?.status === 0 && origin.stdout.trim()
    ? origin.stdout.trim()
    : null;
}

function resolveRelativeSubmoduleUrl(
  repoDir: string,
  metadataUrl: string,
  budget: NewGitlinkRecoveryBudget,
): string | null {
  if (!metadataUrl.startsWith("./") && !metadataUrl.startsWith("../")) {
    return metadataUrl;
  }
  const parentUrl = configuredParentRemoteUrl(repoDir, budget);
  if (!parentUrl) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(parentUrl)) {
    try {
      const base = parentUrl.endsWith("/") ? parentUrl : `${parentUrl}/`;
      return new URL(metadataUrl, base).toString();
    } catch {
      return null;
    }
  }
  if (
    !/^[A-Za-z]:[\\/]/.test(parentUrl) &&
    /^[^/\\:]+:.+/.test(parentUrl)
  ) {
    const colon = parentUrl.indexOf(":");
    const host = parentUrl.slice(0, colon);
    const remotePath = parentUrl.slice(colon + 1);
    return `${host}:${posix.normalize(`${remotePath}/${metadataUrl}`)}`;
  }
  return resolve(parentUrl, metadataUrl);
}

const NEW_GITLINK_RECOVERY_BUDGET_MS = EXTENDED_SUBPROCESS_TIMEOUT_MS;
const NEW_GITLINK_RECOVERY_COMMAND_TIMEOUT_MS = LONG_SUBPROCESS_TIMEOUT_MS;
const NEW_GITLINK_RECOVERY_PROOF_CAP = 32;

interface NewGitlinkRecoveryBudget {
  budgetMs: number;
  commandTimeoutMs: number;
  deadlineNs: bigint | null;
  exhausted: boolean;
  proofCap: number;
  proofsStarted: number;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name];
  const parsed = value && /^[1-9][0-9]*$/.test(value) ? Number(value) : fallback;
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function newGitlinkRecoveryBudget(): NewGitlinkRecoveryBudget {
  return {
    budgetMs: positiveIntegerEnv(
      "AIDLC_TEST_NEW_GITLINK_RECOVERY_BUDGET_MS",
      NEW_GITLINK_RECOVERY_BUDGET_MS,
    ),
    commandTimeoutMs: positiveIntegerEnv(
      "AIDLC_TEST_NEW_GITLINK_RECOVERY_COMMAND_TIMEOUT_MS",
      NEW_GITLINK_RECOVERY_COMMAND_TIMEOUT_MS,
    ),
    deadlineNs: null,
    exhausted: false,
    proofCap: positiveIntegerEnv(
      "AIDLC_TEST_NEW_GITLINK_RECOVERY_PROOF_CAP",
      NEW_GITLINK_RECOVERY_PROOF_CAP,
    ),
    proofsStarted: 0,
  };
}

function remainingNewGitlinkRecoveryMs(
  budget: NewGitlinkRecoveryBudget,
): number | null {
  if (budget.exhausted) return null;
  const now = process.hrtime.bigint();
  if (budget.deadlineNs === null) {
    budget.deadlineNs = now + BigInt(budget.budgetMs) * 1_000_000n;
  }
  const remaining = budget.deadlineNs - now;
  if (remaining <= 0n) {
    budget.exhausted = true;
    return null;
  }
  return Math.min(budget.commandTimeoutMs, Math.ceil(Number(remaining) / 1_000_000));
}

function newGitlinkRecoveryDeadlineError(budget: NewGitlinkRecoveryBudget): string {
  return `new submodule recovery deadline exceeded (${budget.budgetMs}ms cumulative per finalize)`;
}

/** Every recovery subprocess consumes one monotonic, finalize-wide budget. */
function runNewGitlinkRecoveryGit(
  operation: string,
  args: string[],
  budget: NewGitlinkRecoveryBudget,
  input?: string,
): SpawnSyncReturns<string> | null {
  if (remainingNewGitlinkRecoveryMs(budget) === null) return null;
  const commandDeadline = process.hrtime.bigint() +
    BigInt(budget.commandTimeoutMs) * 1_000_000n;
  const commandExpired = (): Error =>
    new Error(`new submodule recovery ${operation} command deadline exceeded (${budget.commandTimeoutMs}ms)`);
  const trace: Array<Record<string, unknown>> = [];
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const startedNs = process.hrtime.bigint();
      const remainingNs = budget.deadlineNs! - startedNs;
      if (remainingNs <= 0n) {
        budget.exhausted = true;
        return null;
      }
      const commandRemainingNs = commandDeadline - startedNs;
      if (commandRemainingNs <= 0n) throw commandExpired();
      const allowanceNs = remainingNs < commandRemainingNs ? remainingNs : commandRemainingNs;
      const timeout = Math.max(1, Math.ceil(Number(allowanceNs) / 1_000_000));
      const wallStartedMs = Date.now();
      const result = spawnSync("git", args, {
        encoding: "utf-8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 512 * 1024 * 1024,
        ...(input === undefined ? {} : { input }),
        timeout,
      });
      const endedNs = process.hrtime.bigint();
      const spawnError = result.error as NodeJS.ErrnoException | undefined;
      // A Windows ETIMEDOUT can arrive early. Only the monotonic deadlines
      // establish expiry, including when a subprocess reports success late.
      budget.exhausted = endedNs >= budget.deadlineNs!;
      const commandDeadlineExceeded = endedNs >= commandDeadline;
      trace.push({
        operation,
        attempt,
        timeoutMs: timeout,
        remainingBeforeMs: Number(remainingNs) / 1_000_000,
        remainingAfterMs: Number(budget.deadlineNs! - endedNs) / 1_000_000,
        commandRemainingBeforeMs: Number(commandRemainingNs) / 1_000_000,
        commandRemainingAfterMs: Number(commandDeadline - endedNs) / 1_000_000,
        elapsedMs: Number(endedNs - startedNs) / 1_000_000,
        wallElapsedMs: Date.now() - wallStartedMs,
        deadlineExceeded: budget.exhausted,
        commandDeadlineExceeded,
        status: result.status,
        signal: result.signal,
        error: spawnError ? {
          code: spawnError.code,
          errno: spawnError.errno,
          syscall: spawnError.syscall,
          message: spawnError.message,
        } : null,
        stderr: (result.stderr ?? "").slice(0, 4096),
      });
      if (budget.exhausted) return null;
      if (commandDeadlineExceeded) throw commandExpired();
      // Match the bounded Windows transport recovery used by test-source.ts:
      // retry once, without restarting either the command or aggregate budget.
      if (process.platform === "win32" && spawnError?.code === "ETIMEDOUT" && attempt === 1) {
        continue;
      }
      return result;
    }
    throw new Error(`new submodule recovery ${operation} attempts exhausted`);
  } finally {
    if (process.env.AIDLC_TEST_NEW_GITLINK_RECOVERY_TRACE === "1") {
      // Flush after the command finishes so diagnostics cannot consume the
      // tiny remainder between a premature timeout and its single retry.
      for (const row of trace) {
        console.error(`AIDLC_RECOVERY_COMMAND ${JSON.stringify({ ...row, attempts: trace.length })}`);
      }
    }
  }
}

function newGitlinkRecoveryError(
  repoDir: string,
  subDir: string,
  path: string,
  metadataUrl: string,
  commit: string,
  budget: NewGitlinkRecoveryBudget,
): string | null {
  if (budget.proofsStarted >= budget.proofCap) {
    return `new submodule recovery proof cap exceeded (${budget.proofCap} per finalize)`;
  }
  if (remainingNewGitlinkRecoveryMs(budget) === null) {
    return newGitlinkRecoveryDeadlineError(budget);
  }
  budget.proofsStarted += 1;
  const endpoint = resolveRelativeSubmoduleUrl(repoDir, metadataUrl, budget);
  if (budget.exhausted) return newGitlinkRecoveryDeadlineError(budget);
  if (!endpoint) {
    return `cannot resolve .gitmodules recovery URL for new submodule ${path}`;
  }
  if (metadataUrl.startsWith("./") || metadataUrl.startsWith("../")) {
    const origin = runNewGitlinkRecoveryGit(
      "submodule-origin",
      ["-C", subDir, "remote", "get-url", "origin"],
      budget,
    );
    if (origin === null) return newGitlinkRecoveryDeadlineError(budget);
    const normalize = (value: string): string =>
      value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      origin.status !== 0 ||
      normalize(origin.stdout) !== normalize(endpoint)
    ) {
      return `new submodule ${path} origin does not match its resolved .gitmodules recovery URL`;
    }
  }
  const advertised = runNewGitlinkRecoveryGit(
    "ls-remote",
    ["ls-remote", endpoint, "HEAD", "refs/heads/*", "refs/tags/*"],
    budget,
  );
  if (advertised === null) return newGitlinkRecoveryDeadlineError(budget);
  if (advertised.status !== 0) {
    return `new submodule ${path} recovery endpoint is unavailable`;
  }
  const advertisedRefs = new Set<string>();
  for (const line of advertised.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [oid, ref] = line.split(/\s+/, 2);
    if (!/^[0-9a-f]{40,64}$/.test(oid) || !ref) continue;
    const baseRef = ref.endsWith("^{}") ? ref.slice(0, -3) : ref;
    if (
      baseRef !== "HEAD" &&
      !baseRef.startsWith("refs/heads/") &&
      !baseRef.startsWith("refs/tags/")
    ) {
      continue;
    }
    if (!ref.endsWith("^{}")) advertisedRefs.add(ref);
  }
  if (advertisedRefs.size === 0) {
    return `new submodule ${path} recovery endpoint advertises no cloneable refs`;
  }
  if (advertisedRefs.size > 10_000) {
    return `new submodule ${path} recovery endpoint advertises too many refs`;
  }
  const recoveryRefspecs = [...advertisedRefs].sort().map((ref) => {
    if (ref === "HEAD") return "+HEAD:refs/aidlc/recovery/HEAD";
    if (ref.startsWith("refs/heads/")) {
      return `+${ref}:refs/aidlc/recovery/heads/${ref.slice("refs/heads/".length)}`;
    }
    return `+${ref}:refs/aidlc/recovery/tags/${ref.slice("refs/tags/".length)}`;
  });
  const recoveryRefspecInput = `${recoveryRefspecs.join("\n")}\n`;
  if (Buffer.byteLength(recoveryRefspecInput, "utf-8") > 1024 * 1024) {
    return `new submodule ${path} recovery endpoint refspecs exceed the size budget`;
  }

  const recoveryRepo = mkdtempSync(
    join(tmpdir(), `aidlc-submodule-recovery-${process.pid}-`),
  );
  try {
    const initialized = runNewGitlinkRecoveryGit(
      "init",
      ["-C", recoveryRepo, "init", "--bare", "-q"],
      budget,
    );
    if (initialized === null) return newGitlinkRecoveryDeadlineError(budget);
    if (initialized.status !== 0) {
      return `cannot initialize recovery proof for new submodule ${path}`;
    }
    const fetched = runNewGitlinkRecoveryGit(
      "fetch",
      [
        "-C",
        recoveryRepo,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--filter=blob:none",
        "--stdin",
        endpoint,
      ],
      budget,
      recoveryRefspecInput,
    );
    if (fetched === null) return newGitlinkRecoveryDeadlineError(budget);
    if (fetched.status !== 0) {
      return `cannot fetch advertised recovery history for new submodule ${path}`;
    }
    const recovered = runNewGitlinkRecoveryGit(
      "cat-file",
      ["-C", recoveryRepo, "cat-file", "-e", `${commit}^{commit}`],
      budget,
    );
    if (recovered === null) return newGitlinkRecoveryDeadlineError(budget);
    if (recovered.status === 0) return null;
  } finally {
    rmSync(recoveryRepo, { recursive: true, force: true });
  }
  return `new submodule ${path} commit ${commit} is not reachable from an advertised recovery ref`;
}

function initializedSubmoduleSourceError(
  subDir: string,
  displayPath: string,
  visited: Set<string>,
  depth = 1,
): string | null {
  if (depth > 64) {
    return `cannot verify initialized submodule ${displayPath}: nesting exceeds 64 levels`;
  }
  let real: string;
  try {
    real = realpathSync(subDir);
  } catch {
    return `cannot resolve initialized submodule ${displayPath}`;
  }
  if (visited.has(real)) return null;
  visited.add(real);
  if (visited.size > 10_000) {
    return "cannot verify initialized submodules: more than 10000 checkouts are materialized";
  }

  const status = spawnSync(
    "git",
    [
      "-C",
      subDir,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (status.status !== 0) {
    return `cannot verify reviewed submodule state for ${displayPath}`;
  }
  if (status.stdout.length > 0) {
    return (
      `cannot bind dirty initialized submodule ${displayPath}; commit or discard its reviewed ` +
      "changes, then re-run the reviewer before finalizing"
    );
  }

  const sourcePaths = workspaceSourceSnapshotPaths(subDir, false);
  if (sourcePaths === null) {
    return `cannot resolve the reviewed source boundary for initialized submodule ${displayPath}`;
  }
  if (sourcePaths.length > 0) {
    const ignored = spawnSync(
      "git",
      ["-C", subDir, "check-ignore", "-z", "--stdin"],
      {
        input: `${sourcePaths.join("\0")}\0`,
        encoding: "utf-8",
        maxBuffer: 512 * 1024 * 1024,
      },
    );
    if (ignored.status !== 0 && ignored.status !== 1) {
      return `cannot verify ignored reviewed source for initialized submodule ${displayPath}`;
    }
    if (ignored.status === 0 && ignored.stdout.length > 0) {
      return (
        `cannot bind dirty initialized submodule ${displayPath}; ignored application source ` +
        "is part of the reviewed fingerprint but cannot be represented by the parent gitlink"
      );
    }
  }

  const gitlinks = spawnSync(
    "git",
    ["-C", subDir, "ls-files", "-s", "-z"],
    { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (gitlinks.status !== 0) {
    return `cannot enumerate nested submodules for ${displayPath}`;
  }
  const trackedNestedPaths = new Set<string>();
  for (const record of gitlinks.stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) {
      return `cannot parse a nested submodule gitlink under ${displayPath}`;
    }
    const nestedPath = record.slice(tab + 1);
    trackedNestedPaths.add(nestedPath.replace(/\\/g, "/"));
    const nestedDir = join(subDir, nestedPath);
    if (!existsSync(join(nestedDir, ".git"))) continue;
    const nestedError = initializedSubmoduleSourceError(
      nestedDir,
      `${displayPath}/${nestedPath.replace(/\\/g, "/")}`,
      visited,
      depth + 1,
    );
    if (nestedError) return nestedError;
  }
  const embeddedPaths = workspaceSourceEmbeddedGitPaths(subDir, false);
  if (embeddedPaths === null) {
    return `cannot resolve embedded Git checkouts under initialized submodule ${displayPath}`;
  }
  for (const embeddedPath of embeddedPaths) {
    if (trackedNestedPaths.has(embeddedPath)) continue;
    const embeddedDir = join(subDir, embeddedPath);
    if (!existsSync(join(embeddedDir, ".git"))) continue;
    const embeddedDisplayPath = `${displayPath}/${embeddedPath}`;
    const embeddedError = initializedSubmoduleSourceError(
      embeddedDir,
      embeddedDisplayPath,
      visited,
      depth + 1,
    );
    if (embeddedError) return embeddedError;
    return (
      `cannot bind embedded Git checkout ${embeddedDisplayPath}: it is not a tracked submodule. ` +
      "Use git submodule add so the parent records a gitlink and .gitmodules recovery metadata, " +
      "or flatten/remove the embedded checkout before re-running review."
    );
  }
  return null;
}

// Materialize the reviewed application bytes as an immutable commit without
// moving the Bolt branch. The temporary index starts from HEAD, overlays the
// worktree, then restores framework-owned paths (shapeSourceSnapshotIndex) so
// the later source merge carries application source only: AI-DLC's records
// from the commit the Bolt shares with `landingBranch`, which prepare
// recorded, so records a Bolt commit carried stay behind; without it, from
// HEAD. Recompute the fingerprint after the object is written to close a
// concurrent-edit window: it must equal the one finalize checked. The
// convergence row carries `fingerprint`, the reviewed one when finalize found
// only files Git ignores moved.
function bindReviewedSource(
  identity: BoltIdentity,
  fingerprint: string,
  recoveryBudget: NewGitlinkRecoveryBudget,
  landingBranch: string | null,
  // The fingerprint finalize checked, when the binding is the reviewed one.
  checked = fingerprint,
): { binding?: SourceBinding; error?: string } {
  const wt = identity.dir;
  const idx = join(tmpdir(), `aidlc-swarm-source-${process.pid}-${randomUUID().slice(0, 8)}`);
  // commit-tree is an internal snapshot operation, not a user-authored commit.
  // Give it a framework-owned identity so finalize does not depend on ambient
  // user.name/user.email configuration (CI and fresh automation often have none).
  const env = {
    ...process.env,
    GIT_INDEX_FILE: idx,
    GIT_AUTHOR_NAME: "AI-DLC",
    GIT_AUTHOR_EMAIL: "aidlc@localhost",
    GIT_COMMITTER_NAME: "AI-DLC",
    GIT_COMMITTER_EMAIL: "aidlc@localhost",
  };
  const git = (args: string[]) => spawnSync("git", ["-C", wt, ...args], {
    env,
    encoding: "utf-8",
    maxBuffer: 512 * 1024 * 1024,
  });
  try {
    const head = git(["rev-parse", "HEAD^{commit}"]);
    if (head.status !== 0 || !head.stdout.trim()) return { error: "cannot resolve the Bolt HEAD commit" };
    if (git(["read-tree", "HEAD"]).status !== 0) return { error: "cannot seed the source snapshot index" };
    const initialSubmodules = git(["ls-files", "-s", "-z"]);
    if (initialSubmodules.status !== 0) {
      return { error: "cannot enumerate pre-shape submodule state" };
    }
    const initialGitlinkPaths = new Set<string>();
    for (const record of initialSubmodules.stdout.split("\0")) {
      if (!record.startsWith("160000 ")) continue;
      const tab = record.indexOf("\t");
      if (tab === -1) {
        return { error: "cannot parse a pre-shape submodule gitlink" };
      }
      initialGitlinkPaths.add(record.slice(tab + 1).replace(/\\/g, "/"));
    }
    if (git(["add", "-A"]).status !== 0) return { error: "cannot stage the reviewed source snapshot" };
    const shared = landingBranch === null ? null : git(["merge-base", "HEAD", `refs/heads/${landingBranch}`]);
    const recordBase = shared?.status === 0 && /^[0-9a-f]{40,64}$/.test(shared.stdout.trim())
      ? shared.stdout.trim()
      : null;
    const shape = shapeSourceSnapshotIndex(wt, idx, true, recordBase);
    if (shape === null) {
      return { error: "cannot apply the reviewed source boundary to the snapshot" };
    }
    if (shape.externalSymlinkPaths.length > 0) {
      const rendered = shape.externalSymlinkPaths.slice(0, 10).join(", ") +
        (
          shape.externalSymlinkPaths.length > 10
            ? ` ... and ${shape.externalSymlinkPaths.length - 10} more`
            : ""
        );
      return {
        error:
          `cannot bind external source symlink target${shape.externalSymlinkPaths.length === 1 ? "" : "s"} ` +
          `(${rendered}); a Source Commit records link text but cannot represent external target bytes. ` +
          "Move the target into the worktree or replace the link before re-running review.",
      };
    }
    const modulesIndexed = git([
      "ls-files",
      "--error-unmatch",
      "--",
      ".gitmodules",
    ]);
    let recoverableNewGitlinks = new Map<string, string>();
    if (modulesIndexed.status === 0) {
      const recoverable = recoverableSubmoduleUrls(wt);
      if (recoverable === null) {
        return { error: "cannot parse .gitmodules recovery metadata" };
      }
      recoverableNewGitlinks = recoverable;
    } else if (modulesIndexed.status !== 1) {
      return { error: "cannot verify .gitmodules snapshot state" };
    }
    // The parent tree can represent only a submodule's checked-out commit
    // (mode 160000), never dirty bytes inside that checkout. The fingerprint
    // deliberately includes those bytes, so accepting them here would produce
    // a Source Commit different from what the reviewer inspected. Fail closed
    // rather than silently retaining the old gitlink. A clean submodule checked
    // out at another commit remains representable: `git add -A` staged its new
    // gitlink above.
    const submodules = git(["ls-files", "-s", "-z"]);
    if (submodules.status !== 0) return { error: "cannot verify reviewed submodule state" };
    const visitedSubmodules = new Set<string>();
    for (const record of submodules.stdout.split("\0")) {
      if (!record.startsWith("160000 ")) continue;
      const tab = record.indexOf("\t");
      if (tab === -1) return { error: "cannot parse a reviewed submodule gitlink" };
      const commit = record.slice(0, tab).split(" ")[1] ?? "";
      if (!/^[0-9a-f]{40,64}$/.test(commit)) {
        return { error: "cannot parse a reviewed submodule commit" };
      }
      const path = record.slice(tab + 1);
      const subDir = join(wt, path);
      if (!existsSync(join(subDir, ".git"))) continue; // uninitialized: no reviewed bytes to carry
      const submoduleError = initializedSubmoduleSourceError(
        subDir,
        path.replace(/\\/g, "/"),
        visitedSubmodules,
      );
      if (submoduleError) return { error: submoduleError };
      const normalizedPath = path.replace(/\\/g, "/");
      if (!initialGitlinkPaths.has(normalizedPath)) {
        const recoveryUrl = recoverableNewGitlinks.get(normalizedPath);
        if (recoveryUrl) {
          const recoveryError = newGitlinkRecoveryError(
            wt,
            subDir,
            normalizedPath,
            recoveryUrl,
            commit,
            recoveryBudget,
          );
          if (recoveryError) return { error: recoveryError };
          continue;
        }
        return {
          error:
            `cannot bind embedded Git checkout ${normalizedPath}: it is not a tracked submodule. ` +
            "Use git submodule add so the parent records a gitlink and .gitmodules recovery metadata, " +
            "or flatten/remove the embedded checkout before re-running review.",
        };
      }
    }
    const rawEntries = filteredRawIndexEntries(
      wt,
      idx,
      shape.includedRegularPaths,
    );
    if (rawEntries === null) return { error: "cannot bind raw bytes for filtered source paths" };
    for (const entry of rawEntries) {
      const indexed = git(["ls-files", "-s", "-z", "--", entry.path]);
      const mode = indexed.status === 0 ? indexed.stdout.slice(0, indexed.stdout.indexOf(" ")) : "";
      if (!/^100(?:644|755)$/.test(mode)) {
        return { error: `cannot resolve the index mode for filtered path ${entry.path}` };
      }
      const raw = git(["hash-object", "-w", "--no-filters", "--", entry.path]);
      if (raw.status !== 0 || raw.stdout.trim() !== entry.sha) {
        return { error: `cannot materialize raw reviewed bytes for filtered path ${entry.path}` };
      }
      if (git(["update-index", "--cacheinfo", mode, entry.sha, entry.path]).status !== 0) {
        return { error: `cannot bind raw reviewed bytes for filtered path ${entry.path}` };
      }
    }
    const tree = git(["write-tree"]);
    if (tree.status !== 0 || !tree.stdout.trim()) return { error: "cannot write the reviewed source tree" };
    const commit = git(["commit-tree", tree.stdout.trim(), "-p", head.stdout.trim(), "-m", `Reviewed source for Bolt ${identity.slug}`]);
    if (commit.status !== 0 || !commit.stdout.trim()) return { error: "cannot create the immutable reviewed-source commit" };
    const after = worktreeSourceFingerprint(wt);
    if (after === null || !sameWorkspaceSource(checked, after)) {
      return { error: "source-fingerprint mismatch while binding the reviewed source; re-run the reviewer" };
    }
    const commitSha = commit.stdout.trim();
    const ref = identity.legacy
      ? `${identity.reviewedSourceRefPrefix}${commitSha}`
      : reviewedSourceRef(identity.intentId8, identity.slug, commitSha);
    const retained = git(["update-ref", ref, commitSha]);
    if (retained.status !== 0) {
      return { error: "cannot retain the immutable reviewed-source commit" };
    }
    return { binding: { fingerprint, commit: commitSha } };
  } finally {
    rmSync(idx, { force: true });
  }
}

// --- Audit emission (this tool owns the whole swarm taxonomy) ---------------
//
// The engine is read-only and the conductor (prose) never emits audit events, so
// the deterministic tool is the sole emitter. SWARM_STARTED fires once per batch
// in `prepare`; SWARM_DEGRADED fires there too when the conductor reports a loud
// downgrade. The per-unit pair, the per-failed-unit baton row, and the batch
// tally all fire from `finalize`, the authoritative gate.

function buildingChatField(pd: string): { Session?: string } {
  const chat = hostNamesThisChat(pd) ? commandChat(pd) : null;
  return chat ? { Session: chat } : {};
}

function emitSwarmStarted(
  pd: string,
  batch: string,
  units: string[],
  obligations: string[],
  concurrency: string,
  attempt: SwarmAttemptStamp,
  resumed: Record<string, string> = {},
  resumeFingerprints: Record<string, string> = {},
  landingBranch: string | null = null,
): void {
  appendAuditEntry(
    "SWARM_STARTED",
    {
      "Batch number": batch,
      "Unit names": units.join(","),
      "Unit obligations": obligations.join(","),
      "Concurrency cap": concurrency,
      Stage: attempt.stage,
      "Run floor": attempt.floor,
      ...(landingBranch ? { "Landing branch": landingBranch } : {}),
      // The chat that started the batch, where the host names it: a second
      // chat's `next` leaves the batch to it (swarmBuildingChat).
      ...buildingChatField(pd),
      ...(Object.keys(resumed).length ? {
        "Resumed": "true",
        "Checkpoint": "swarm-batch",
        "Resume revisions": JSON.stringify(resumed),
        "Resume execution fingerprints": JSON.stringify(resumeFingerprints),
      } : {}),
    },
    pd
  );
}

// Loud-degrade: AIDLC_USE_SWARM=1 was requested but the Workflow tool was
// unavailable, so the conductor ran the subagent floor. The referee makes the
// substrate difference invisible to convergence, but the downgrade is recorded.
function emitSwarmDegraded(pd: string, batch: string, requested: DriverName): void {
  appendAuditEntry(
    "SWARM_DEGRADED",
    {
      "Batch number": batch,
      "Requested driver": requested,
      "Fallback driver": "subagent",
    },
    pd
  );
}

// Each converged row carries the exact attempt stamp captured by prepare.
// Finalize must never recompute this from current state: a late retry against a
// preserved prior-attempt worktree would otherwise be mislabeled as current.
// The authority a convergence row carries: the verification command and the
// reviewed source it was verified at. A later finalize compares its fresh
// values with the row on record through the same fields.
function convergedRowFields(
  batch: string,
  unit: string,
  attempt: SwarmAttemptStamp,
  binding?: SourceBinding,
  sourceFreshnessBypassed = false,
  commandSha256?: string,
): Record<string, string> {
  return {
    "Batch number": batch,
    "Unit name": unit,
    Stage: attempt.stage,
    "Run floor": attempt.floor,
    ...(commandSha256 ? { "Command SHA-256": commandSha256 } : {}),
    ...(binding
      ? {
          "Source Fingerprint": binding.fingerprint,
          "Source Commit": binding.commit,
        }
      : sourceFreshnessBypassed
        ? { "Source Freshness Bypass": "true" }
        : {}),
  };
}

// The reviewed source is compared by content: each finalize binds the reviewed
// tree under a fresh commit, so the commit differs while the source is the same.
const CONVERGED_AUTHORITY_FIELDS = ["Command SHA-256", "Source Fingerprint", "Source Freshness Bypass"] as const;

function emitUnitConverged(
  pd: string,
  batch: string,
  unit: string,
  attempt: SwarmAttemptStamp,
  binding?: SourceBinding,
  sourceFreshnessBypassed = false,
  commandSha256?: string,
): void {
  appendAuditEntry(
    "SWARM_UNIT_CONVERGED",
    convergedRowFields(batch, unit, attempt, binding, sourceFreshnessBypassed, commandSha256),
    pd
  );
}

function emitUnitFailed(
  pd: string,
  batch: string,
  unit: string,
  reason: FailureReason
): void {
  appendAuditEntry(
    "SWARM_UNIT_FAILED",
    { "Batch number": batch, "Unit name": unit, Reason: reason },
    pd
  );
}

function emitBatonReturned(
  pd: string,
  batch: string,
  unit: string,
  reason: FailureReason
): void {
  appendAuditEntry(
    "SWARM_BATON_RETURNED",
    { "Batch number": batch, "Unit name": unit, Reason: reason },
    pd
  );
}

function emitSwarmCompleted(
  pd: string,
  batch: string,
  convergedCount: number,
  failedCount: number
): void {
  appendAuditEntry(
    "SWARM_COMPLETED",
    {
      "Batch number": batch,
      "Converged count": String(convergedCount),
      "Failed count": String(failedCount),
    },
    pd
  );
}

// Close a failed unit's per-Bolt lifecycle by composing `aidlc-bolt fail` (emits
// BOLT_FAILED paired with the BOLT_STARTED that `start --worktree` emitted).
// Preserves the worktree per the halt-and-ask contract. Best-effort: the swarm's
// own SWARM_UNIT_FAILED is the authoritative swarm signal, so a failure to emit
// BOLT_FAILED must not mask it.
function emitBoltFailed(pd: string, unit: string, errorSummary: string): void {
  runTool(
    "aidlc-bolt.ts",
    ["fail", "--name", unit, "--slug", swarmBoltSlug(unit), "--error", errorSummary],
    pd
  );
}

// --- prepare ----------------------------------------------------------------

interface SwarmResume {
  unit: string;
  worktree: string;
  recordPrefix: string;
  revision: string;
  // Current executable content, also used to bind retries to the dispatched
  // snapshot. This fingerprint alone does not certify human approval.
  approvalFingerprint: string;
  alreadyResumed: boolean;
  recreate: boolean;
  recovering: boolean;
  creation: string;
  discardedSha256?: string;
  approvedBaseCommit?: string;
}

function resumeJournalPath(pd: string, revision: string, unit: string): string {
  const root = recordDir(pd);
  if (!root) throw new Error("Resume requires an active intent record.");
  return join(root, ".aidlc-swarm-resumes", revision, `${swarmBoltSlug(unit)}.json`);
}

function readResumeJournal(pd: string, revision: string, unit: string): {
  revision: string; approvalFingerprint: string; creation: string; discardedSha256?: string;
} | null {
  const path = resumeJournalPath(pd, revision, unit);
  assertNoSymlinkInChainOrThrow(realpathSync(pd), relative(pd, path));
  if (!existsSync(path)) return null;
  return JSON.parse(readRegularFileNoFollowOrThrow(path, "swarm resume journal").toString("utf-8"));
}

function writeResumeJournal(pd: string, resume: SwarmResume): void {
  const path = resumeJournalPath(pd, resume.revision, resume.unit);
  assertNoSymlinkInChainOrThrow(realpathSync(pd), relative(pd, path));
  mkdirSync(dirname(path), { recursive: true });
  writeBufferAtomic(path, Buffer.from(JSON.stringify({
    revision: resume.revision,
    approvalFingerprint: resume.approvalFingerprint,
    creation: resume.creation,
    ...(resume.discardedSha256 ? { discardedSha256: resume.discardedSha256 } : {}),
  })));
}

/** A row recording that `unit`'s source landed in this batch and attempt. */
function isSourceMergedRow(row: AuditShardEvent, unit: string, batch: string, attempt: SwarmAttemptStamp): boolean {
  return row.event === "SWARM_SOURCE_MERGED" &&
    auditBlockField(row.block, "Unit name") === unit &&
    auditBlockField(row.block, "Batch number") === batch &&
    auditBlockField(row.block, "Stage") === attempt.stage &&
    auditBlockField(row.block, "Run floor") === attempt.floor;
}

function latestResumeRow(rows: readonly AuditShardEvent[]): AuditShardEvent | null {
  const latest = maximalAttemptEvents(rows);
  return latest.length === 1 ? latest[0] : null;
}

function checkpointRevision(row: AuditShardEvent): string {
  return createHash("sha256").update(row.block, "utf-8").digest("hex");
}

function currentCheckpointRejection(
  rows: AuditShardEvent[], batch: string, unit: string, floor: string,
): AuditShardEvent | null {
  const gate = latestResumeRow(rows.filter((row) =>
    (row.event === "GATE_REJECTED" || row.event === "GATE_APPROVED") &&
    auditBlockField(row.block, "Checkpoint") === "swarm-batch" &&
    auditBlockField(row.block, "Stage") === "code-generation" &&
    auditBlockField(row.block, "Run floor") === floor &&
    auditBlockField(row.block, "Batch number") === batch &&
    (auditBlockField(row.block, "Unit") === unit ||
      (auditBlockField(row.block, "Unit") === null &&
        splitCsv(auditBlockField(row.block, "Units") ?? "").includes(unit))),
  ));
  return gate?.event === "GATE_REJECTED" ? gate : null;
}

function resumedRevision(row: AuditShardEvent, unit: string, field = "Resume revisions"): string | null {
  try {
    const revisions = JSON.parse(auditBlockField(row.block, field) ?? "{}");
    return typeof revisions?.[unit] === "string" ? revisions[unit] : null;
  } catch {
    return null;
  }
}

function resumeGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  if (result.status !== 0) throw new Error(`Cannot validate preserved worktree: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function resumeCommonDir(cwd: string): string {
  const dirs = gitCommonDirOf(cwd);
  if (!dirs.ok) throw new Error(`Cannot validate preserved worktree: ${dirs.stderr}`);
  return dirs.common;
}

function resumePathKey(path: string): string {
  const canonical = realpathSync(path).replaceAll("\\", "/");
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function resumeMissingPathKey(path: string): string {
  let existing = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error("Cannot resolve missing worktree location.");
    suffix.unshift(basename(existing));
    existing = parent;
  }
  const canonical = resolve(realpathSync(existing), ...suffix).replaceAll("\\", "/");
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function resumeCreationMatches(
  pd: string, row: AuditShardEvent, batch: string, unit: string,
  identity: BoltIdentity, attempt: SwarmAttemptStamp, repoName: string | null,
): boolean {
  const path = auditBlockField(row.block, "Worktree path");
  const recordPrefix = relativeRecordDir(pd);
  const slug = identity.slug;
  return recordPrefix !== null && row.event === "WORKTREE_CREATED" &&
    auditBlockField(row.block, "Bolt slug") === slug &&
    auditBlockField(row.block, "Branch name") === identity.branch &&
    auditBlockField(row.block, "Intent record") === recordPrefix &&
    auditBlockField(row.block, "Repo") === (repoName ?? "-") &&
    auditBlockField(row.block, "Swarm Unit") === unit &&
    auditBlockField(row.block, "Swarm Batch") === batch &&
    auditBlockField(row.block, "Swarm Stage") === attempt.stage &&
    auditBlockField(row.block, "Swarm Run floor") === attempt.floor &&
    path !== null &&
    resumeMissingPathKey(resolveAuditWorktreePath(pd, path)) === resumeMissingPathKey(identity.dir);
}

function currentDiscardedSwarmSlot(
  pd: string, batch: string, unit: string, identity: BoltIdentity, attempt: SwarmAttemptStamp,
  repoName: string | null, rows: AuditShardEvent[],
): AuditShardEvent | null {
  const slug = identity.slug;
  if (existsSync(identity.dir)) return null;
  const creation = latestResumeRow(rows.filter((row) => row.event === "WORKTREE_CREATED" &&
    auditBlockField(row.block, "Bolt slug") === slug));
  const discard = latestResumeRow(rows.filter((row) => row.event === "WORKTREE_DISCARDED" &&
    auditBlockField(row.block, "Bolt slug") === slug));
  const started = latestResumeRow(rows.filter((row) => row.event === "BOLT_STARTED" &&
    auditBlockField(row.block, "Bolt slug") === slug));
  const path = discard && auditBlockField(discard.block, "Worktree path");
  if (!creation || !discard || !path ||
    auditBlockField(discard.block, "Reason") !== "agent-discard" ||
    !attemptEventDefinitelyBefore(creation, discard) ||
    (started !== null && !attemptEventDefinitelyBefore(started, discard))) return null;
  const discardedPath = resumeMissingPathKey(resolveAuditWorktreePath(pd, path));
  let slot = identity;
  if (discardedPath !== resumeMissingPathKey(slot.dir)) {
    // Native discard may precede the namespace upgrade. Both lifecycle rows
    // must still identify the same slot and this intent's exact swarm attempt.
    slot = legacyBoltIdentity(pd, identity.intentId8, slug);
    if (discardedPath !== resumeMissingPathKey(slot.dir)) return null;
  }
  return !existsSync(slot.dir) &&
    resumeCreationMatches(pd, creation, batch, unit, slot, attempt, repoName)
    ? discard : null;
}

function validateSwarmResume(
  pd: string, batch: string, unit: string, identity: BoltIdentity, attempt: SwarmAttemptStamp,
  repoCwd: string, repoName: string | null,
): SwarmResume {
  const state = readStateFile(pd);
  if (getField(state, "Construction Checkpoints") !== "enabled" ||
    getField(state, "Construction Iteration") !== "stage-major" ||
    getField(state, "Construction Execution") !== "swarm" || attempt.stage !== "code-generation") {
    throw new Error("--resume-existing requires a Code Generation swarm checkpoint revision.");
  }
  const marker = readActiveDirectiveMarker(pd, state);
  if (marker?.version !== 2 || marker.kind !== "invoke-swarm" ||
    marker.stage !== attempt.stage || !marker.units?.includes(unit)) {
    throw new Error(`${unit}: resume requires a live Code Generation swarm directive naming this unit.`);
  }
  const dag = resolveBoltDag(pd);
  if (dag.state !== "ok" || !dag.batches[Number(batch) - 1]?.includes(unit)) {
    throw new Error(`${unit}: resume batch does not match the authoritative Unit DAG.`);
  }
  const unreadable: string[] = [];
  const rows = readAuditShardEvents(pd, undefined, undefined, unreadable);
  if (unreadable.length) throw new Error("Cannot resume from unreadable audit evidence.");
  const rejection = currentCheckpointRejection(rows, batch, unit, attempt.floor);
  if (!rejection || auditBlockField(rejection.block, "Run floor") !== attempt.floor ||
    auditBlockField(rejection.block, "Intent") !== activeIntentUuid(pd) ||
    auditBlockField(rejection.block, "User Input") !== "Request Changes" ||
    !auditBlockField(rejection.block, "Reason")?.trim()) {
    throw new Error(`${unit}: resume requires a current, explicit swarm-batch Request Changes for this intent and attempt.`);
  }
  const revision = checkpointRevision(rejection);
  const slug = identity.slug;
  const worktree = identity.dir;
  const recordPrefix = relativeRecordDir(pd);
  if (!recordPrefix) throw new Error(`${unit}: active intent record is unavailable.`);
  assertNoSymlinkInChainOrThrow(realpathSync(pd), relative(pd, worktree));
  const creation = latestResumeRow(rows.filter((row) => row.event === "WORKTREE_CREATED" &&
    auditBlockField(row.block, "Bolt slug") === slug));
  const approval = evaluateCodeGenerationApproval(pd, { unit });
  if (!codeGenerationExecutionAllowed(pd, { unit }, approval) || !approval.approvalFingerprint) {
    throw new Error(`${unit}: resume requires current Plan Approval or an allowed continuation: ${approval.reason}`);
  }
  const executionFingerprint = approval.approvalFingerprint;
  const journal = readResumeJournal(pd, revision, unit);
  const matchingJournal = !!creation && journal?.revision === revision &&
    journal.approvalFingerprint === executionFingerprint &&
    journal.creation === checkpointRevision(creation);
  // Native source landing removes its child. A checkpoint revision may create a
  // new child only after that exact prior Unit source was durably landed.
  if (!existsSync(worktree)) {
    const merged = latestResumeRow(rows.filter((row) => isSourceMergedRow(row, unit, batch, attempt) &&
      auditBlockField(row.block, "Repo") === (repoName ?? "-")));
    const converged = merged && latestResumeRow(rows.filter((row) =>
      row.event === "SWARM_UNIT_CONVERGED" &&
      auditBlockField(row.block, "Unit name") === unit &&
      auditBlockField(row.block, "Batch number") === batch &&
      auditBlockField(row.block, "Stage") === attempt.stage &&
      auditBlockField(row.block, "Run floor") === attempt.floor &&
      auditBlockField(row.block, "Source Commit") === auditBlockField(merged.block, "Source Commit") &&
      attemptEventDefinitelyBefore(row, merged)));
    const matchingCreation = (row: AuditShardEvent): boolean =>
      resumeCreationMatches(pd, row, batch, unit, identity, attempt, repoName);
    const landedCreation = converged && latestResumeRow(rows.filter((row) =>
      matchingCreation(row) && attemptEventDefinitelyBefore(row, converged)));
    if (!creation || !matchingCreation(creation) || !merged || !converged || !landedCreation ||
      !attemptEventDefinitelyBefore(converged, merged) ||
      !attemptEventDefinitelyBefore(merged, rejection) ||
      auditBlockField(merged.block, "Source Commit") !== auditBlockField(converged.block, "Source Commit")) {
      throw new Error(`${unit}: missing worktree has no completed native source landing for this checkpoint revision.`);
    }
    const latestStart = latestResumeRow(rows.filter((row) =>
      row.event === "BOLT_STARTED" && auditBlockField(row.block, "Bolt slug") === slug));
    const needsDiscard = creation.block !== landedCreation.block ||
      (latestStart !== null && !attemptEventDefinitelyBefore(latestStart, rejection));
    let discardedSha256: string | undefined;
    let approvedBaseCommit: string | undefined;
    if (needsDiscard) {
      // The old landing remains the source anchor, but it cannot by itself
      // authorize replacing a subsequently created/prepared worker.
      const discard = currentDiscardedSwarmSlot(pd, batch, unit, identity, attempt, repoName, rows);
      if (!discard || !attemptEventDefinitelyBefore(rejection, discard)) {
        throw new Error(`${unit}: a missing prepared revision requires a matching native discard after its latest creation and start; preserve remaining work and finish the documented abort/discard before retrying.`);
      }
      discardedSha256 = checkpointRevision(discard);
      approvedBaseCommit = codeGenerationDiscardedBase(pd, unit, repoCwd, repoName, discardedSha256) ?? undefined;
    } else if (parseRefsList(getField(state, "Bolt Refs") ?? "").includes(slug)) {
      throw new Error(`${unit}: missing worktree still has an active Bolt registration without a current native discard.`);
    }
    return {
      unit, worktree, recordPrefix, revision, approvalFingerprint: executionFingerprint,
      alreadyResumed: false, recreate: true, recovering: false, creation: checkpointRevision(creation),
      ...(discardedSha256 ? { discardedSha256 } : {}),
      ...(approvedBaseCommit ? { approvedBaseCommit } : {}),
    };
  }
  if (!matchingJournal && relativeRecordDir(worktree) !== recordPrefix) {
    throw new Error(`${unit}: preserved worktree belongs to a different or unavailable intent.`);
  }
  const metaPath = join(worktree, ".aidlc", "worktree-meta.json");
  assertNoSymlinkInChainOrThrow(realpathSync(worktree), relative(worktree, metaPath));
  const meta = JSON.parse(readRegularFileNoFollowOrThrow(metaPath, "preserved worktree metadata").toString("utf-8"));
  const recordedPath = creation && auditBlockField(creation.block, "Worktree path");
  const branch = identity.branch;
  const rootCommon = resumePathKey(resumeCommonDir(repoCwd));
  const childCommon = resumePathKey(resumeCommonDir(worktree));
  const commonHash = createHash("sha256").update(rootCommon).digest("hex");
  if (!creation || !recordedPath ||
    resumePathKey(resolveAuditWorktreePath(pd, recordedPath)) !== resumePathKey(worktree) ||
    resumePathKey(resumeGit(worktree, ["rev-parse", "--show-toplevel"])) !== resumePathKey(worktree) ||
    resumeGit(worktree, ["symbolic-ref", "--quiet", "HEAD"]) !== `refs/heads/${branch}` ||
    rootCommon !== childCommon || meta.version !== 1 || meta.boltSlug !== slug ||
    meta.intentRecord !== recordPrefix || meta.repoSelector !== repoName ||
    (meta.gitCommonDirHash !== commonHash &&
      (typeof meta.gitCommonDir !== "string" || resumePathKey(meta.gitCommonDir) !== rootCommon)) ||
    meta.swarmUnit !== unit || meta.swarmBatch !== batch ||
    meta.swarmStage !== attempt.stage || meta.swarmFloor !== attempt.floor ||
    auditBlockField(creation.block, "Branch name") !== branch ||
    auditBlockField(creation.block, "Intent record") !== recordPrefix ||
    auditBlockField(creation.block, "Repo") !== (repoName ?? "-") ||
    auditBlockField(creation.block, "Swarm Unit") !== unit ||
    auditBlockField(creation.block, "Swarm Batch") !== batch ||
    auditBlockField(creation.block, "Swarm Stage") !== attempt.stage ||
    auditBlockField(creation.block, "Swarm Run floor") !== attempt.floor ||
    auditBlockField(creation.block, "Base commit") !== meta.baseCommit ||
    auditBlockField(creation.block, "Base Source Listing") !== meta.baseSourceListing) {
    throw new Error(`${unit}: preserved worktree does not match its immutable intent, repository, unit, batch, and attempt provenance.`);
  }
  const listingPath = join(worktree, ".aidlc", "base-source-listing.tsv");
  assertNoSymlinkInChainOrThrow(realpathSync(worktree), relative(worktree, listingPath));
  const listing = readRegularFileNoFollowOrThrow(listingPath, "preserved base listing").toString("utf-8");
  if (`sha256:${sourceListingSha256(listing)}` !== meta.baseSourceListing || parseSourceListing(listing) === null) {
    throw new Error(`${unit}: preserved worktree base source evidence is invalid.`);
  }
  const started = latestResumeRow(rows.filter((row) => row.event === "BOLT_STARTED" &&
    auditBlockField(row.block, "Bolt slug") === slug));
  const swarmStart = latestResumeRow(rows.filter((row) => row.event === "SWARM_STARTED" &&
    auditBlockField(row.block, "Batch number") === batch &&
    splitCsv(auditBlockField(row.block, "Unit names") ?? "").includes(unit)));
  const alreadyResumed = !!started && !!swarmStart &&
    attemptEventDefinitelyBefore(rejection, started) && attemptEventDefinitelyBefore(started, swarmStart) &&
    resumedRevision(swarmStart, unit) === revision &&
    auditBlockField(swarmStart.block, "Run floor") === attempt.floor;
  const recovering = !alreadyResumed && matchingJournal &&
    (!swarmStart || attemptEventDefinitelyBefore(swarmStart, rejection) ||
      attemptEventDefinitelyBefore(swarmStart, creation));
  if (!alreadyResumed && !recovering) {
    const converged = latestResumeRow(rows.filter((row) => row.event === "SWARM_UNIT_CONVERGED" &&
      auditBlockField(row.block, "Unit name") === unit));
    if (!started || !converged || !attemptEventDefinitelyBefore(started, converged) ||
      !attemptEventDefinitelyBefore(converged, rejection) ||
      auditBlockField(converged.block, "Stage") !== attempt.stage ||
      auditBlockField(converged.block, "Batch number") !== batch ||
      auditBlockField(converged.block, "Run floor") !== attempt.floor ||
      parseRefsList(getField(state, "Bolt Refs") ?? "").includes(slug)) {
      throw new Error(`${unit}: resume requires the completed, merged prior Bolt; active or partially re-forked worktrees are not replaced.`);
    }
  }
  const childStatePath = worktreeStateFilePath(worktree, recordPrefix);
  const childState = recovering && !existsSync(childStatePath) ? "" :
    readRegularFileNoFollowOrThrow(childStatePath, "preserved worktree state").toString("utf-8");
  if (getField(childState, "Merge-Held") === "true") throw new Error(`${unit}: resolve its held merge before resuming.`);
  // A plan approved again after this revision resumed is prepare's to hand to
  // the resumed build, as for a build prepared in this attempt.
  const discardedSha256 = matchingJournal ? journal?.discardedSha256 : undefined;
  if (!alreadyResumed) validateCodeGenerationWorktreeApproval(pd, worktree, unit, discardedSha256);
  return {
    unit, worktree, recordPrefix, revision, alreadyResumed, recovering, recreate: false,
    creation: checkpointRevision(creation), approvalFingerprint: executionFingerprint,
    ...(discardedSha256 ? { discardedSha256 } : {}),
  };
}

// A plan revised and approved again since the build was prepared or resumed:
// prepare hands it to the build, as the first prepare did, so the worker builds
// the plan the person approved last. An unchanged approval leaves the build
// exactly as it is.
function buildHoldsEarlierPlan(projectDir: string, unit: string, worktree: string): boolean {
  const parentFingerprint = evaluateCodeGenerationApproval(projectDir, { unit }).approvalFingerprint;
  const childQuestions = join(codeGenerationRecordDir(worktree, unit), "code-generation-questions.md");
  const childFingerprint = existsSync(childQuestions)
    ? questionsFileApprovalFingerprint(readFileSync(childQuestions, "utf-8")) : null;
  return !!parentFingerprint && parentFingerprint !== childFingerprint;
}

// The build holds what the new approval does not describe (its worker's edits
// not committed, or commits the main code's history does not contain), so the
// new plan cannot be handed to it in place. Nothing is changed; the person
// chooses between the work it holds and the plan they approved. Keeping it is
// offered only where its landing runs: work that converged in this attempt
// lands by the same merge run again, and any other work only through the
// build's own check, which refuses while the build holds the earlier plan.
// Any other refusal on the way names its own step.
function planNotHandedOver(
  projectDir: string, batch: string, unit: string, worktree: string, attempt: SwarmAttemptStamp, error: unknown,
): string {
  const notHanded = `Unit ${unit}: the plan approved again could not be handed to its existing build`;
  if (!(error instanceof WorktreeHoldsItsOwnWorkError)) {
    return `${notHanded}. The build and its work are kept. ${error instanceof Error ? error.message : String(error)}`;
  }
  let landsAsItIs = mergedBackConvergence(projectDir, batch, unit, swarmBoltSlug(unit), attempt) !== null;
  if (!landsAsItIs) {
    try {
      landsAsItIs = readCodeGenerationWorktreeSourceBaseline(worktree, unit) !== null;
    } catch {
      // The check's refusal: the landing would stop on it.
    }
  }
  const holds = error.holds === "uncommitted"
    ? "which holds work of its own that is not committed" : "whose commits are not in the main code's history";
  return `${notHanded}, ${holds}. The build and its work are kept. ` +
    "To build the new plan, set this Unit's current work aside (abort and discard it) " +
    (landsAsItIs ? "and run prepare again; to keep the current work instead, land it as it is." : "and run prepare again.");
}

function archiveSwarmResume(resume: SwarmResume): string {
  const root = join(resume.worktree, resume.recordPrefix);
  const archive = join(root, ".aidlc-swarm-resumes", resume.revision);
  assertNoSymlinkInChainOrThrow(realpathSync(resume.worktree), relative(resume.worktree, archive));
  mkdirSync(dirname(archive), { recursive: true });
  mkdirSync(archive, { recursive: true });
  const complete = join(archive, "archived.json");
  // The original archive is immutable. On an interrupted Bolt fork, preserve
  // its partial records separately before retrying the same revision.
  const destination = existsSync(complete)
    ? join(archive, "attempts", randomUUID()) : archive;
  mkdirSync(destination, { recursive: true });
  for (const [label, path, move] of [
    ["state.md", worktreeStateFilePath(resume.worktree, resume.recordPrefix), false],
    ["audit", dirname(worktreeAuditFilePath(resume.worktree, resume.recordPrefix)), true],
    ["runtime-graph.json", worktreeRuntimeGraphPath(resume.worktree, resume.recordPrefix), true],
    ["plan.md", join(root, "construction", resume.unit, "code-generation", "code-generation-plan.md"), false],
    ["instructions.md", join(root, "construction", resume.unit, "code-generation", "unit-test-instructions.md"), false],
    ["questions.md", join(root, "construction", resume.unit, "code-generation", "code-generation-questions.md"), false],
  ] as const) {
    assertNoSymlinkInChainOrThrow(realpathSync(resume.worktree), relative(resume.worktree, path));
    const target = join(destination, label);
    if (!existsSync(path) || existsSync(target)) continue;
    if (move) renameSync(path, target);
    else writeBufferAtomic(target, readRegularFileNoFollowOrThrow(path, "preserved revision record"));
  }
  if (!existsSync(complete)) writeBufferAtomic(complete, Buffer.from(JSON.stringify({ revision: resume.revision })));
  return archive;
}

function releasePreparationRegistration(pd: string, unit: string): void {
  // Only used before a SWARM_STARTED dispatch boundary: a newly created fork
  // failed, or its exact revision journal was validated for recovery. Preserve
  // files and release only this Unit's registration, never merge partial state.
  const slug = swarmBoltSlug(unit);
  if (!parseRefsList(getField(readStateFile(pd), "Bolt Refs") ?? "").includes(slug)) return;
  const failed = runTool("aidlc-bolt.ts", [
    "fail", "--name", unit, "--slug", slug,
    "--error", "Interrupted swarm preparation; source and records preserved for recovery",
  ], pd);
  if (!failed.ok) throw new Error(`${unit}: could not close interrupted Bolt before retry: ${failed.stderr.trim()}`);
  withAuditLock(pd, () => {
    const state = readStateFile(pd);
    const refs = getField(state, "Bolt Refs") ?? "";
    if (!parseRefsList(refs).includes(slug)) return;
    writeStateFile(pd, setFieldStrict(state, "Bolt Refs", removeSlug(refs, slug)));
  });
}

// The worktree of a Unit prepared in the current attempt, or null. It exists,
// its metadata names this unit, batch, stage, attempt and repository (the
// fields resume compares), and the attempt's own SWARM_STARTED named the unit.
// A failed fork (no start row), another attempt's leftover and a discarded
// worker are not retained; they take the ordinary path, which refuses.
function retainedSwarmWorktree(
  pd: string, batch: string, unit: string, identity: BoltIdentity, attempt: SwarmAttemptStamp, repoName: string | null,
): string | null {
  const worktree = identity.dir;
  const metaPath = join(worktree, ".aidlc", "worktree-meta.json");
  if (!existsSync(worktree) || !existsSync(metaPath)) return null;
  let meta: Record<string, unknown>;
  try {
    assertNoSymlinkInChainOrThrow(realpathSync(worktree), relative(worktree, metaPath));
    meta = JSON.parse(readRegularFileNoFollowOrThrow(metaPath, "prepared worktree metadata").toString("utf-8"));
  } catch {
    return null;
  }
  if (meta.version !== 1 || meta.boltSlug !== identity.slug || meta.swarmUnit !== unit || meta.swarmBatch !== batch ||
    meta.swarmStage !== attempt.stage || meta.swarmFloor !== attempt.floor || meta.repoSelector !== repoName) return null;
  const prepared = preparedSwarmAttempt(pd, batch, unit, identity);
  return prepared !== null && prepared.stage === attempt.stage && prepared.floor === attempt.floor ? worktree : null;
}

// A claimed Unit whose records already merged back in this attempt: its slug has
// left Bolt Refs and the attempt's BOLT_STARTED is followed by BOLT_COMPLETED,
// STATE_MERGED, AUDIT_MERGED and its own SWARM_UNIT_CONVERGED row. Returns that
// convergence row (the latest), or null. A finalize run again after the Unit's
// landing failed reads it to tell a plain re-invocation from a retry whose
// source or verification command moved.
function mergedBackConvergence(
  pd: string, batch: string, unit: string, slug: string, attempt: SwarmAttemptStamp | undefined,
): AuditShardEvent | null {
  if (!attempt) return null;
  if (parseRefsList(getField(readStateFile(pd), "Bolt Refs") ?? "").includes(slug)) return null;
  const rows = readAuditShardEvents(pd);
  const started = latestResumeRow(rows.filter((row) =>
    row.event === "BOLT_STARTED" && auditBlockField(row.block, "Bolt slug") === slug));
  if (!started) return null;
  const followed = (event: string, field: string, value: string): boolean => rows.some((row) =>
    row.event === event && auditBlockField(row.block, field) === value && attemptEventDefinitelyBefore(started, row));
  if (!followed("BOLT_COMPLETED", "Bolt slug", slug) || !followed("STATE_MERGED", "Bolt slug", slug) ||
    !followed("AUDIT_MERGED", "Bolt slug", slug)) return null;
  return latestResumeRow(rows.filter((row) => row.event === "SWARM_UNIT_CONVERGED" &&
    auditBlockField(row.block, "Unit name") === unit && auditBlockField(row.block, "Batch number") === batch &&
    auditBlockField(row.block, "Stage") === attempt.stage && auditBlockField(row.block, "Run floor") === attempt.floor &&
    attemptEventDefinitelyBefore(started, row)));
}

// Whether a convergence row on record carries exactly the authority this
// finalize verified: the same command digest and the same reviewed source.
function convergenceRowCurrent(row: AuditShardEvent, fresh: Record<string, string>): boolean {
  return CONVERGED_AUTHORITY_FIELDS.every((field) => (auditBlockField(row.block, field) ?? null) === (fresh[field] ?? null));
}

function resolveSwarmSelection(projectDir: string, flags: Record<string, string>): WorkflowSelection {
  const ambient = resolveWorkflowSelection(projectDir);
  if (flags.intent === undefined && flags.space === undefined) return ambient;
  const explicit = resolveWorkflowSelection(projectDir, { intent: flags.intent, space: flags.space });
  // State, approval, and audit helpers follow the session workflow, so an
  // explicit selector cannot redirect only the Bolt side of a swarm operation.
  if (explicit.space !== ambient.space || explicit.intent !== ambient.intent) {
    fail(`swarm commands follow the session's active workflow (${ambient.space}/${ambient.intent}); switch to ${explicit.space}/${explicit.intent} instead of passing --intent/--space`);
  }
  return ambient;
}

function handlePrepare(rest: string[]): void {
  const { flags } = parseArgs(rest);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  const selected = resolveSwarmSelection(projectDir, flags);

  if (!flags.batch || !/^[1-9][0-9]*$/.test(flags.batch)) {
    fail("prepare requires --batch <positive integer>");
  }
  if (!flags.units) {
    fail("prepare requires --units <comma-separated unit names>");
  }
  const units = splitCsv(flags.units);
  if (units.length === 0) {
    fail("--units resolved to an empty list");
  }
  if (new Set(units).size !== units.length) fail("prepare requires duplicate-free unit names");
  const resumeExisting = flags["resume-existing"] !== undefined;
  if (resumeExisting && flags["resume-existing"] !== "true") fail("--resume-existing is a boolean flag");
  if (flags["degraded-from"]) {
    const requested = flags["degraded-from"] as DriverName;
    if (!DRIVER_VALUES.includes(requested)) {
      fail(`--degraded-from must be one of: ${DRIVER_VALUES.join(", ")}`);
    }
  }
  const state = readStateFile(projectDir);
  const stage = (getField(state, "Current Stage") ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  // Human lines for input changes accepted under a lowered guard when
  // Code Generation starts for the batch's units.
  const swarmChangeNotices: string[] = [];
  const requiresExecutionAllowance = requiresCodeGenerationApproval(state);
  if (requiresExecutionAllowance) {
    const invalid = units
      .map((unit) => ({ unit, approval: evaluateCodeGenerationApproval(projectDir, { unit }) }))
      .filter(({ unit, approval }) => !codeGenerationExecutionAllowed(projectDir, { unit }, approval));
    if (invalid.length > 0) {
      fail(
        "prepare requires a current, explicitly approved Code Generation plan or an allowed continuation for every " +
          `unit before worktrees are forked: ${invalid
            .map(({ unit, approval }) => `${unit} (${approval.reason})`)
            .join("; ")}`,
      );
    }
  }
  const dag = resolveBoltDag(projectDir, flags.intent, flags.space);
  if (dag.state === "malformed") {
    fail(
      `prepare cannot resolve the authoritative unit DAG: ${dag.reason} ` +
        `(${dag.detail}). Fix unit-of-work-dependency.md before starting the swarm.`,
    );
  }
  const stageDefinition = resolveStage(stage);
  if (dag.state !== "ok") {
    fail("prepare requires a current resolved Unit DAG");
  }
  for (const unit of units) {
    if (!dag.units.includes(unit)) {
      fail(`prepare unit "${unit}" is not in the current resolved Unit DAG`);
    }
    if (
      stageDefinition &&
      filterProducesByKind(
        stageDefinition.produces_kinds,
        stageDefinition.produces ?? [],
        dag.unitKinds?.get(unit) ?? null,
      ).length === 0
    ) {
      fail(`prepare unit "${unit}" has no applicable required outputs for stage "${stage}"`);
    }
  }
  assertUniqueSwarmBoltSlugs(dag.units);

  // The construction repo this batch targets. resolveConstructionRepo errors
  // on a multi-repo intent with no --repo (forwarded as the batch failure), infers
  // the lone repo for a single-repo intent, and yields cwd=projectDir for a legacy
  // intent. The repoCwd is where `--base` is derived from and is forwarded to
  // every `aidlc-worktree create` so the worktree forks in-repo.
  let repoCwd: string;
  let repoName: string | null;
  try {
    const resolved = resolveConstructionRepo(projectDir, flags.repo, flags.intent, flags.space);
    repoCwd = resolved.cwd;
    repoName = resolved.repo;
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  // The Units land on the branch checked out here, whatever base they fork
  // from; a detached checkout names none.
  const checkedOut = currentBranch(repoCwd);
  const landingBranch = checkedOut === "HEAD" ? null : checkedOut;
  const base = flags.base ?? checkedOut;
  const concurrency =
    flags.concurrency && /^[1-9][0-9]*$/.test(flags.concurrency)
      ? flags.concurrency
      : String(units.length);
  const attempt = currentSwarmAttempt(projectDir);
  if (!attempt) {
    fail(
      "prepare could not resolve the current stage attempt from state and audit",
    );
  }
  const resumes = new Map<string, SwarmResume>();
  const discardedPreparations = new Map<string, { discardedSha256: string; approvedBaseCommit?: string }>();
  const identities = new Map<string, BoltIdentity>();
  const identityErrors = new Map<string, string>();
  for (const unit of units) {
    try {
      identities.set(unit, resolveBoltIdentity(projectDir, swarmBoltSlug(unit), selected));
    } catch (error) {
      if (!(error instanceof BoltIdentityError)) throw error;
      identityErrors.set(unit, error.message);
    }
  }
  // A Unit already prepared in this attempt keeps its worktree. The person's
  // Retry after a failed landing, or a session that comes back, runs this
  // command again; the Unit's fork, Bolt start and approval transfer already
  // happened, so nothing is re-forked and the parent's moved source (a staged
  // landing, a peer that landed first) is no reason to ask for the plan again.
  // A changed plan still fails the approval check above; a checkpoint revision,
  // a discard and --resume-existing keep their own paths.
  const retained = new Map<string, string>();
  if (!resumeExisting) {
    for (const [unit, identity] of identities) {
      const worktree = retainedSwarmWorktree(projectDir, flags.batch, unit, identity, attempt, repoName);
      if (worktree !== null) retained.set(unit, worktree);
    }
  }
  if (resumeExisting) {
    if (!selected.intent || relativeRecordDir(projectDir, selected.intent, selected.space) !== relativeRecordDir(projectDir)) {
      fail("--resume-existing must target the active intent and space");
    }
    try {
      withAuditLock(projectDir, () => {
        for (const unit of units) {
          if (identityErrors.has(unit)) continue;
          resumes.set(unit, validateSwarmResume(projectDir, flags.batch, unit, identities.get(unit)!, attempt, repoCwd, repoName));
        }
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (!resumeExisting && getField(state, "Construction Checkpoints") === "enabled") {
    const rows = readAuditShardEvents(projectDir);
    if (units.some((unit) => currentCheckpointRejection(rows, flags.batch, unit, attempt.floor))) {
      fail("This batch has a checkpoint revision. Re-run prepare with --resume-existing using current Plan Approval or an allowed continuation.");
    }
  }
  if (!resumeExisting && requiresExecutionAllowance) {
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(projectDir, undefined, undefined, unreadable);
    if (unreadable.length) fail("prepare cannot recover discarded workers from unreadable audit evidence");
    for (const unit of units) {
      if (identityErrors.has(unit)) continue;
      const discard = currentDiscardedSwarmSlot(projectDir, flags.batch, unit, identities.get(unit)!, attempt, repoName, rows);
      if (!discard) continue;
      const discardedSha256 = checkpointRevision(discard);
      const approvedBaseCommit = codeGenerationDiscardedBase(
        projectDir, unit, repoCwd, repoName, discardedSha256,
      ) ?? undefined;
      discardedPreparations.set(unit, {
        discardedSha256, ...(approvedBaseCommit ? { approvedBaseCommit } : {}),
      });
    }
  }
  // The commit each Unit forks from, as the preflight below decides it.
  const forkBases = new Map<string, string>();
  if (requiresExecutionAllowance) {
    try {
      // Validate the entire batch before the first fork or generation receipt.
      // An approved dirty parent is not a reproducible worktree base.
      for (const unit of units) {
        if (identityErrors.has(unit) || retained.has(unit)) continue;
        if (!resumes.has(unit) || resumes.get(unit)!.recreate) {
          const resume = resumes.get(unit) ?? discardedPreparations.get(unit);
          forkBases.set(unit, validateCodeGenerationForkApproval(
            projectDir, unit, repoCwd, repoName,
            resume?.approvedBaseCommit ?? base, resume?.discardedSha256,
          ));
        }
      }
    } catch (error) {
      if (error instanceof UnitsNotBuiltAtOnceError) fail(error.message);
      fail(`prepare source preflight failed before creating worktrees: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (requiresExecutionAllowance) {
    try {
      for (const unit of units) {
        if (identityErrors.has(unit) || retained.has(unit)) continue;
        swarmChangeNotices.push(...beginCodeGeneration(projectDir, { unit }));
      }
    } catch (error) {
      fail(`prepare could not start protected Code Generation authority: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Record a loud downgrade BEFORE the batch-start row, if the conductor reports
  // one. The driver-selection read (AIDLC_USE_SWARM) is conductor-side; the tool
  // only learns a degrade happened via this flag.
  if (flags["degraded-from"]) {
    emitSwarmDegraded(
      projectDir,
      flags.batch,
      flags["degraded-from"] as DriverName,
    );
  }

  const prepared: {
    unit: string;
    ok: boolean;
    worktree_path?: string;
    base_commit?: string;
    resumed?: boolean;
    retained?: boolean;
    approval_transferred?: boolean;
    revision?: string;
    archive_path?: string;
    error?: string;
  }[] = [];
  // Forward the RESOLVED repo name (not the raw flag) so every sibling primitive
  // anchors to the same repo — an inferred lone repo is passed explicitly too, so
  // create/merge/discard never re-resolve to a different repo than prepare chose.
  const repoArgs = repoName ? ["--repo", repoName] : [];
  const workflowSelectors = selected.intent ? ["--intent", selected.intent, "--space", selected.space] : [];
  for (const unit of units) {
    const boltSlug = swarmBoltSlug(unit);
    const identityError = identityErrors.get(unit);
    if (identityError !== undefined) {
      prepared.push({ unit, ok: false, error: `worktree create failed: ${identityError}` });
      continue;
    }
    const identity = identities.get(unit)!;
    const kept = retained.get(unit);
    if (kept !== undefined) {
      let transferred = false;
      if (requiresExecutionAllowance && buildHoldsEarlierPlan(projectDir, unit, kept)) {
        try {
          swarmChangeNotices.push(...beginCodeGeneration(projectDir, { unit }));
          bindCodeGenerationWorktreeApproval(projectDir, kept, unit);
          transferred = true;
        } catch (error) {
          prepared.push({
            unit, ok: false, worktree_path: kept, retained: true,
            error: planNotHandedOver(projectDir, flags.batch, unit, kept, attempt, error),
          });
          continue;
        }
      }
      prepared.push({ unit, ok: true, worktree_path: kept, retained: true, ...(transferred ? { approval_transferred: true } : {}) });
      continue;
    }
    const resume = resumes.get(unit);
    const discarded = resume ?? discardedPreparations.get(unit);
    if (resume && !resume.recreate && resume.alreadyResumed && requiresExecutionAllowance &&
      buildHoldsEarlierPlan(projectDir, unit, resume.worktree)) {
      // Its Code Generation start was published by the batch's beginCodeGeneration
      // pass, which covers every Unit not retained.
      try {
        bindCodeGenerationWorktreeApproval(projectDir, resume.worktree, unit, resume.discardedSha256);
      } catch (error) {
        prepared.push({
          unit, ok: false, worktree_path: resume.worktree, resumed: true,
          error: planNotHandedOver(projectDir, flags.batch, unit, resume.worktree, attempt, error),
        });
        continue;
      }
      prepared.push({
        unit, ok: true, worktree_path: resume.worktree, resumed: true, revision: resume.revision, approval_transferred: true,
      });
      continue;
    }
    if (resume && !resume.recreate) {
      let archive: string | undefined;
      try {
        if (!resume.alreadyResumed) {
          const checked = withAuditLock(projectDir, () =>
            validateSwarmResume(projectDir, flags.batch, unit, identity, attempt, repoCwd, repoName));
          if (checked.revision !== resume.revision) throw new Error(`${unit}: checkpoint revision changed before resume`);
          if (checked.approvalFingerprint !== resume.approvalFingerprint) {
            throw new Error(`${unit}: executable plan changed before resume; retry prepare against the current plan`);
          }
          writeResumeJournal(projectDir, checked);
          archive = archiveSwarmResume(checked);
          if (checked.recovering) releasePreparationRegistration(projectDir, unit);
          const started = runTool("aidlc-bolt.ts", [
            "start", "--worktree", "--slug", boltSlug, "--batch", flags.batch, "--name", unit,
            ...repoArgs, ...workflowSelectors,
          ], projectDir);
          if (!started.ok) throw new Error(`resume Bolt start failed: ${started.stderr.trim() || started.stdout.trim()}`);
          bindCodeGenerationWorktreeApproval(projectDir, resume.worktree, unit, checked.discardedSha256);
          const approval = evaluateCodeGenerationApproval(projectDir, { unit });
          if (!codeGenerationExecutionAllowed(projectDir, { unit }, approval)) {
            throw new Error(`${unit}: Code Generation is no longer allowed during resume: ${approval.reason}`);
          }
          if (approval.approvalFingerprint !== checked.approvalFingerprint) {
            throw new Error(`${unit}: executable plan changed during resume; preserve the active work and resolve the interrupted resume before retrying`);
          }
        }
        prepared.push({
          unit, ok: true, worktree_path: resume.worktree, resumed: true,
          revision: resume.revision, ...(archive ? { archive_path: archive } : {}),
        });
      } catch (error) {
        prepared.push({
          unit, ok: false, worktree_path: resume.worktree,
          ...(archive ? { archive_path: archive } : {}),
          error: `${error instanceof Error ? error.message : String(error)}; existing source and revision records were preserved`,
        });
      }
      continue;
    }
    const discardedSha256 = discarded?.discardedSha256;
    if (discardedSha256) {
      try {
        withAuditLock(projectDir, () => {
          if (resume) {
            const checked = validateSwarmResume(projectDir, flags.batch, unit, identity, attempt, repoCwd, repoName);
            if (!checked.recreate || checked.discardedSha256 !== discardedSha256 ||
              checked.approvedBaseCommit !== discarded?.approvedBaseCommit) {
              throw new Error(`${unit}: discarded revision authority changed before recreation`);
            }
          } else {
            const rows = readAuditShardEvents(projectDir);
            const checked = currentDiscardedSwarmSlot(projectDir, flags.batch, unit, identity, attempt, repoName, rows);
            if (!checked || checkpointRevision(checked) !== discardedSha256 ||
              currentCheckpointRejection(rows, flags.batch, unit, attempt.floor) ||
              (codeGenerationDiscardedBase(projectDir, unit, repoCwd, repoName, discardedSha256) ?? undefined) !== discarded?.approvedBaseCommit) {
              throw new Error(`${unit}: discarded worker authority changed before recreation`);
            }
          }
          // The native discard is already the audit authority for releasing
          // this missing slot. Reconcile only its stale projection; peers and
          // all source remain unchanged. No partial child state is merged.
          const current = readStateFile(projectDir);
          const refs = getField(current, "Bolt Refs") ?? "";
          if (parseRefsList(refs).includes(boltSlug)) {
            writeStateFile(projectDir, setFieldStrict(current, "Bolt Refs", removeSlug(refs, boltSlug)));
          }
        });
      } catch (error) {
        prepared.push({ unit, ok: false, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }
    const created = runTool(
      "aidlc-worktree.ts",
      [
        "create",
        "--slug",
        boltSlug,
        "--base",
        forkBases.get(unit) ?? discarded?.approvedBaseCommit ?? base,
        "--swarm-unit",
        unit,
        "--swarm-batch",
        flags.batch,
        "--swarm-stage",
        attempt.stage,
        "--swarm-floor",
        attempt.floor,
        ...repoArgs,
        ...workflowSelectors,
      ],
      projectDir
    );
    if (!created.ok) {
      prepared.push({
        unit,
        ok: false,
        error: `worktree create failed: ${created.stderr.trim() || created.stdout.trim()}`,
      });
      continue;
    }
    let worktreeDir: string;
    let baseCommit: string | undefined;
    try {
      ({ worktree_path: worktreeDir, base_commit: baseCommit } = JSON.parse(created.stdout));
    } catch {
      prepared.push({
        unit,
        ok: false,
        error: "could not parse worktree_path from aidlc-worktree create",
      });
      continue;
    }
    if (resume) {
      const creation = latestResumeRow(readAuditShardEvents(projectDir).filter((row) =>
        row.event === "WORKTREE_CREATED" && auditBlockField(row.block, "Bolt slug") === boltSlug));
      if (!creation) throw new Error(`${unit}: created worktree lacks native provenance`);
      resume.creation = checkpointRevision(creation);
      resume.recreate = false;
      writeResumeJournal(projectDir, resume);
    }
    const started = runTool(
      "aidlc-bolt.ts",
      ["start", "--worktree", "--slug", boltSlug, "--batch", flags.batch, "--name", unit, ...repoArgs, ...workflowSelectors],
      projectDir
    );
    if (!started.ok) {
      if (!resume) releasePreparationRegistration(projectDir, unit);
      prepared.push({
        unit,
        ok: false,
        worktree_path: worktreeDir,
        error: `bolt start failed: ${started.stderr.trim() || started.stdout.trim()}; ${
          resume ? "retry prepare --resume-existing to recover this revision" :
            `source was preserved; run ${aidlcDispatcherInvocation("worktree discard")} --slug ${boltSlug} before retrying prepare`}`,
      });
      continue;
    }
    try {
      copyIntentRecords(projectDir, selected, worktreeDir, stageDefinition?.slug ?? stage);
    } catch (error) {
      if (!resume) releasePreparationRegistration(projectDir, unit);
      prepared.push({
        unit, ok: false, worktree_path: worktreeDir,
        error: `copying the intent's records into the worktree failed: ${error instanceof Error ? error.message : String(error)}; ${
          resume ? "retry prepare --resume-existing to recover this revision" :
            `source was preserved; run ${aidlcDispatcherInvocation("worktree discard")} --slug ${boltSlug} before retrying prepare`}`,
      });
      continue;
    }
    if (requiresExecutionAllowance) {
      try {
        bindCodeGenerationWorktreeApproval(projectDir, worktreeDir, unit, discarded?.discardedSha256);
        if (resume) {
          const approval = evaluateCodeGenerationApproval(projectDir, { unit });
          if (!codeGenerationExecutionAllowed(projectDir, { unit }, approval) ||
            approval.approvalFingerprint !== resume.approvalFingerprint) {
            throw new Error(`${unit}: Code Generation allowance or executable plan changed during recreation`);
          }
        }
      } catch (error) {
        if (!resume) releasePreparationRegistration(projectDir, unit);
        prepared.push({
          unit, ok: false, worktree_path: worktreeDir,
          error: `worktree Plan Approval transfer failed: ${error instanceof Error ? error.message : String(error)}; ${
            resume ? "retry prepare --resume-existing to recover this revision" :
              `source was preserved; run ${aidlcDispatcherInvocation("worktree discard")} --slug ${boltSlug} before retrying prepare`}`,
        });
        continue;
      }
    }
    prepared.push({
      unit, ok: true, worktree_path: worktreeDir, base_commit: baseCommit,
      ...(resume ? { resumed: true, revision: resume.revision } : {}),
    });
  }

  // Stamp only worktrees this invocation actually created and started. Emitting
  // before creation would let a failed re-prepare in a later stage attempt
  // relabel an old preserved worktree with the current attempt, allowing stale
  // data to pass finalize's exact-attempt check.
  const readyUnits = prepared
    .filter((unit) => unit.ok && !unit.retained && !resumes.get(unit.unit)?.alreadyResumed)
    .map((unit) => unit.unit);
  if (readyUnits.length > 0) {
    emitSwarmStarted(
      projectDir,
      flags.batch,
      readyUnits,
      dag.units,
      concurrency,
      attempt,
      Object.fromEntries(readyUnits.filter((unit) => resumes.has(unit)).map((unit) => [unit, resumes.get(unit)!.revision])),
      Object.fromEntries(readyUnits.filter((unit) => resumes.has(unit)).map((unit) => [unit, resumes.get(unit)!.approvalFingerprint])),
      landingBranch,
    );
  }

  const step = offerStep(swarmChangeNotices.join("\n"));
  console.log(
    JSON.stringify(
      {
        batch: flags.batch,
        base,
        ...(landingBranch ? { landing_branch: landingBranch } : {}),
        concurrency: Number(concurrency),
        units: prepared,
        ...(swarmChangeNotices.length > 0 ? { change_notices: swarmChangeNotices } : {}),
        ...(step === null ? {} : { offer_note: step }),
      },
      null,
      2
    )
  );
  // Exit 2 if any worktree failed to fork — the conductor must take the baton.
  process.exit(prepared.some((p) => !p.ok) ? 2 : 0);
}

// --- check ------------------------------------------------------------------

function handleCheck(rest: string[]): void {
  const { positional, flags } = parseArgs(rest);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  const selection = resolveSwarmSelection(projectDir, flags);

  const unit = positional[0] ?? flags.unit;
  if (!unit) {
    fail("check requires a unit name (positional `check <unit>` or --unit <unit>)");
  }
  const boltSlug = swarmBoltSlug(unit);
  let identity: BoltIdentity;
  try {
    identity = resolveBoltIdentity(projectDir, boltSlug, selection);
  } catch (error) {
    if (error instanceof BoltIdentityError) fail(error.message);
    throw error;
  }
  const check = swarmCheckCommand(projectDir, flags["check-cmd"], "check");
  const showOutput = flags["show-output"] !== undefined;
  if (showOutput && flags["show-output"] !== "true") fail("--show-output is a boolean flag");
  const timeoutMs = swarmCheckTimeout(flags);

  const verdict = verdictFor(unit, projectDir, identity, check.command, flags["test-file"], showOutput, timeoutMs);
  if (!verdict.exists) {
    fail(`no worktree for unit "${unit}" - run \`prepare\` first`);
  }
  if (verdict.confineError) {
    console.log(
      JSON.stringify({
        unit,
        converged: false,
        tampered: false,
        reason: "error",
        detail: verdict.confineError,
      })
    );
    process.exit(1);
  }

  const genuine = verdict.converged && !verdict.tampered;
  const out: Record<string, unknown> = {
    unit,
    converged: verdict.converged,
    tampered: verdict.tampered,
    reason: verdict.tampered || verdict.timedOutMs !== undefined ? "error" : null,
  };
  const details = [
    ...(verdict.timedOutMs !== undefined ? [stoppedCheckDetail(verdict.timedOutMs, "check")] : []),
    ...(verdict.tampered ? ["protected test file was modified"] : []),
  ];
  if (details.length > 0) out.detail = details.join("; ");
  if (verdict.tamperNotice) out.change_notices = [verdict.tamperNotice];
  console.log(JSON.stringify(out));
  // Exit 0 ONLY for a genuine convergence — the seam the ultracode script and
  // the conductor gate on (a worker's self-claim is never read).
  process.exit(genuine ? 0 : 1);
}

// --- finalize ---------------------------------------------------------------

function handleFinalize(rest: string[]): void {
  const { positional, flags } = parseArgs(rest);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  const selection = resolveSwarmSelection(projectDir, flags);

  const batch = flags.batch ?? positional[0];
  if (!batch || !/^[1-9][0-9]*$/.test(batch)) {
    fail("finalize requires --batch <positive integer>");
  }
  const timeoutMs = swarmCheckTimeout(flags);
  withdrawProtectedQuestions(projectDir, "*");
  const check = swarmCheckCommand(projectDir, flags["check-cmd"], "finalize");
  const claimed = flags.claimed ? splitCsv(flags.claimed) : [];
  // The universe of units in the batch; defaults to the claimed set when the
  // conductor passes only --claimed (then declined-unit accounting is a no-op).
  const allUnits = flags.units ? splitCsv(flags.units) : claimed.slice();
  const workflowSelectors = selection.intent ? ["--intent", selection.intent, "--space", selection.space] : [];
  const dag = resolveBoltDag(projectDir, flags.intent, flags.space);
  if (dag.state !== "ok") fail("finalize requires a current resolved Unit DAG");
  const currentStage = (getField(readStateFile(projectDir), "Current Stage") ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  const stageDefinition = resolveStage(currentStage);
  for (const unit of new Set([...allUnits, ...claimed])) {
    swarmBoltSlug(unit);
    if (!dag.units.includes(unit)) {
      fail(`finalize unit "${unit}" is not in the current resolved Unit DAG`);
    }
    if (
      stageDefinition &&
      filterProducesByKind(
        stageDefinition.produces_kinds,
        stageDefinition.produces ?? [],
        dag.unitKinds?.get(unit) ?? null,
      ).length === 0
    ) {
      fail(`finalize unit "${unit}" has no applicable required outputs for stage "${currentStage}"`);
    }
  }
  const claimedSet = new Set(claimed);
  const testFile = flags["test-file"];
  const review = reviewerRequirement(projectDir);
  const currentAttempt = currentSwarmAttempt(projectDir);

  const identities = new Map<string, BoltIdentity>();
  for (const unit of allUnits) {
    try {
      identities.set(unit, resolveBoltIdentity(projectDir, swarmBoltSlug(unit), selection));
    } catch (error) {
      if (error instanceof BoltIdentityError) fail(error.message);
      throw error;
    }
  }

  // A claimed Unit whose source already landed in this attempt and whose
  // worktree is gone has nothing to re-verify. Recording it as failed would
  // contradict the landing, so refuse before the loop below runs checks or
  // writes rows; the batch checkpoint's Request Changes rebuilds it instead.
  const missing = allUnits.filter((unit) => claimedSet.has(unit) && !existsSync(identities.get(unit)!.dir));
  if (currentAttempt && missing.length > 0) {
    const rows = readAuditShardEvents(projectDir);
    const landed = missing.filter((unit) => rows.some((row) => isSourceMergedRow(row, unit, batch, currentAttempt)));
    if (landed.length > 0) {
      fail(
        `finalize: ${landed.join(", ")} already landed in batch ${batch} with worktrees removed, ` +
        "so there is nothing to re-verify and nothing was recorded. Use the batch checkpoint instead: " +
        `${aidlcDispatcherInvocation("bolt swarm-checkpoint")} --action status --batch ${batch} --units "<batch units>".`,
      );
    }
  }

  // Optional per-declined-unit typed reasons: `--reasons a=unsatisfiable,b=budget-exhausted`.
  // The conductor judged WHY each unclaimed unit gave up (knowledge → conductor,
  // D-I); the tool records that attribution faithfully (determinism → tool),
  // mirroring how --claimed / --degraded-from carry conductor decisions. Applies
  // ONLY to declined units — a claimed unit's reason is always the tool's own
  // re-verify verdict, so the lying-conductor guard cannot be talked out of an
  // `error`. Unparseable / out-of-enum entries are rejected loudly rather than
  // silently downgraded; an unlisted declined unit defaults to `cap-exhausted`.
  const declinedReasons: Record<string, FailureReason> = {};
  if (flags.reasons) {
    for (const pair of splitCsv(flags.reasons)) {
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        fail(`--reasons entry must be <unit>=<reason>: "${pair}"`);
      }
      const unit = pair.slice(0, eq).trim();
      swarmBoltSlug(unit);
      const reason = pair.slice(eq + 1).trim() as FailureReason;
      if (!DECLINED_REASONS.includes(reason)) {
        fail(`--reasons reason for "${unit}" must be one of: ${DECLINED_REASONS.join(", ")}`);
      }
      declinedReasons[unit] = reason;
    }
  }

  // Re-verify every claimed unit (the lying-conductor guard) and account for any
  // declined unit the conductor did not claim.
  const results: UnitResult[] = [];
  const genuine: string[] = [];
  const preparedAttempts = new Map<string, SwarmAttemptStamp>();
  const sourceBindings = new Map<string, SourceBinding>();
  const recordSnapshots = new Map<string, ReviewedRecordSnapshot>();
  const sourceFreshnessBypassed =
    process.env.AIDLC_SKIP_SOURCE_FRESHNESS === "1";
  const recoveryBudget = newGitlinkRecoveryBudget();
  for (const unit of allUnits) {
    const identity = identities.get(unit)!;
    if (claimedSet.has(unit)) {
      const verdict = verdictFor(unit, projectDir, identity, check.command, testFile, false, timeoutMs);
      const preparedAttempt = preparedSwarmAttempt(
        projectDir,
        batch,
        unit,
        identity,
      );
      if (!preparedAttempt) {
        results.push({
          unit,
          status: "failed",
          reason: "error",
          detail:
            "no stamped SWARM_STARTED boundary for this unit and batch; run prepare in the current attempt",
        });
      } else if (
        !currentAttempt ||
        preparedAttempt.stage !== currentAttempt.stage ||
        preparedAttempt.floor !== currentAttempt.floor
      ) {
        results.push({
          unit,
          status: "failed",
          reason: "error",
          detail:
            `prepared swarm attempt ${preparedAttempt.stage}/${preparedAttempt.floor} ` +
            `does not match the current attempt ` +
            `${currentAttempt ? `${currentAttempt.stage}/${currentAttempt.floor}` : "(unresolved)"}`,
        });
      } else if (!verdict.exists) {
        results.push({
          unit,
          status: "failed",
          reason: "error",
          detail: "no worktree on re-verify (prepare not run?)",
        });
      } else if (verdict.confineError) {
        results.push({ unit, status: "failed", reason: "error", detail: verdict.confineError });
      } else if (verdict.tampered) {
        results.push({
          unit,
          status: "failed",
          reason: "error",
          detail: "convergence rejected: protected test file was modified",
          tampered: true,
        });
      } else if (verdict.converged) {
        const receipt: ReceiptCheck = review.error
          ? { error: review.error }
          : review.reviewer
            ? reviewerReceiptError(
                projectDir,
                unit,
                identity,
                review.stage,
                review.reviewer,
                review.reviewClass,
                review.maxIterations,
              )
            : { error: null };
        if (receipt.error) {
          results.push({
            unit,
            status: "failed",
            reason: "error",
            detail: receipt.error,
          });
        } else {
          const captured = stageDefinition
            ? captureReviewedRecordSnapshot(
                projectDir,
                identity,
                unit,
                stageDefinition,
                receipt,
              )
            : { error: `cannot resolve stage "${currentStage}"` };
          const bound = receipt.sourceFingerprint
            ? bindReviewedSource(
                identity,
                receipt.sourceFingerprint,
                recoveryBudget,
                preparedLandingBranch(readAuditShardEvents(projectDir), batch, unit),
                receipt.checkedSourceFingerprint,
              )
            : {};
          if (captured.error || !captured.snapshot) {
            results.push({
              unit,
              status: "failed",
              reason: "error",
              detail: captured.error ?? `cannot snapshot record artifacts for unit "${unit}"`,
            });
          } else if (bound.error) {
            results.push({
              unit,
              status: "failed",
              reason: "error",
              detail: bound.error,
            });
          } else {
            if (bound.binding) sourceBindings.set(unit, bound.binding);
            recordSnapshots.set(unit, captured.snapshot);
            genuine.push(unit);
            preparedAttempts.set(unit, preparedAttempt);
            const notices = [
              ...(verdict.tamperNotice ? [verdict.tamperNotice] : []),
              ...recordAcceptedChanges(projectDir, receipt.accepted ?? []),
            ];
            results.push({ unit, status: "converged", ...(notices.length > 0 ? { change_notices: notices } : {}) });
          }
        }
      } else {
        results.push({
          unit,
          status: "failed",
          reason: "error",
          detail: verdict.timedOutMs !== undefined
            ? `claimed converged, but on re-verify ${stoppedCheckDetail(verdict.timedOutMs, "finalize")}`
            : "claimed converged but the check command did not pass on re-verify",
        });
      }
    } else {
      // The conductor did not claim this unit: its driver loop ended without
      // convergence. The conductor may attribute a typed reason via --reasons
      // (e.g. `unsatisfiable` when it judged the unit fundamentally unbuildable,
      // `budget-exhausted` when the ultracode token ceiling stopped it); absent
      // an attribution, `cap-exhausted` is the catch-all (the loop ended without
      // convergence and the conductor offered no finer classification).
      const reason = declinedReasons[unit] ?? "cap-exhausted";
      results.push({
        unit,
        status: "failed",
        reason,
        detail:
          reason === "cap-exhausted"
            ? "unit not claimed converged by the conductor"
            : `unit not claimed converged; conductor attributed: ${reason}`,
      });
    }
  }

  // Serialised HOLD-MERGE merge-back of the genuine passes only (sorted for a
  // deterministic merge order). release-merge is idempotent — safe whether or not
  // the lock was ever held; complete --merge reaches the add/add-conflict abort
  // pinned at the composed surface by the worktree-merge tests.
  const mergeFailures: { unit: string; detail: string }[] = [];
  // A Unit whose records merged back earlier in this attempt (finalize run again
  // after its landing failed) is reported converged as it stands: the Bolt's
  // state and audit never merge twice. With the same command and reviewed
  // source, no second convergence row is written. When the Retry's worker moved
  // the source, or the person authorized another verification command, the
  // re-reviewed record artifacts land again and a new convergence row carries
  // the current authority, so the landing and the batch checkpoint read it.
  const mergedBefore = new Set<string>();
  for (const unit of [...genuine].sort()) {
    const boltSlug = swarmBoltSlug(unit);
    const recordSnapshot = recordSnapshots.get(unit);
    // A record edit that could not be merged is said on the Unit's row.
    const landRecords = (): string | null => {
      if (!recordSnapshot) return `reviewed record snapshot is missing for unit "${unit}"`;
      const lines: string[] = [];
      const error = mergeReviewedRecordSnapshot(projectDir, unit, recordSnapshot, lines);
      const row = results.find((result) => result.unit === unit)!;
      if (lines.length > 0) row.change_notices = [...(row.change_notices ?? []), ...lines];
      return error;
    };
    const mergedBack = mergedBackConvergence(projectDir, batch, unit, boltSlug, preparedAttempts.get(unit));
    if (mergedBack !== null) {
      const fresh = convergedRowFields(
        batch, unit, preparedAttempts.get(unit)!, sourceBindings.get(unit), sourceFreshnessBypassed, check.sha256,
      );
      if (convergenceRowCurrent(mergedBack, fresh)) {
        mergedBefore.add(unit);
        continue;
      }
      const refreshError = landRecords();
      if (refreshError !== null) mergeFailures.push({ unit, detail: refreshError });
      continue;
    }
    const recordMergeError = landRecords();
    if (recordMergeError !== null) {
      mergeFailures.push({ unit, detail: recordMergeError });
      continue;
    }
    runTool("aidlc-bolt.ts", ["release-merge", "--slug", boltSlug, ...workflowSelectors], projectDir);
    const merged = runTool(
      "aidlc-bolt.ts",
      ["complete", "--merge", "--slug", boltSlug, "--batch", batch, "--name", unit, ...workflowSelectors],
      projectDir
    );
    if (!merged.ok) {
      mergeFailures.push({ unit, detail: merged.stderr.trim() || merged.stdout.trim() });
    }
  }

  // Authoritative audit trail: one row per unit, the baton per failed unit, the
  // batch tally to close. A converged unit whose merge-back FAILED gets no
  // SWARM_UNIT_CONVERGED row: that row is the engine's batch-advance signal, and
  // emitting it for a unit whose metadata never landed on main would advance the
  // run past an unmerged unit. It gets no SWARM_UNIT_FAILED row either - the
  // unit did converge; the failure envelope + exit 2 carry the merge outcome.
  // The row lands when a finalize retry scoped to that unit merges cleanly (the
  // worktree is preserved and release-merge is idempotent, so the retry is a
  // pure re-invocation - no prepare).
  const mergeFailed = new Set(mergeFailures.map((f) => f.unit));
  for (const r of results) {
    if (r.status === "converged") {
      if (!mergeFailed.has(r.unit) && !mergedBefore.has(r.unit)) {
        const attempt = preparedAttempts.get(r.unit);
        if (attempt) {
          emitUnitConverged(
            projectDir,
            batch,
            r.unit,
            attempt,
            sourceBindings.get(r.unit),
            sourceFreshnessBypassed,
            check.sha256,
          );
        }
      }
    } else {
      emitUnitFailed(projectDir, batch, r.unit, r.reason ?? "error");
      emitBoltFailed(projectDir, r.unit, r.detail ?? `unit "${r.unit}" failed: ${r.reason}`);
    }
  }
  const failedResults = results.filter((r) => r.status === "failed");
  for (const r of failedResults) {
    emitBatonReturned(projectDir, batch, r.unit, r.reason ?? "error");
  }

  const convergedCount = genuine.length;
  const failedCount = failedResults.length;
  emitSwarmCompleted(projectDir, batch, convergedCount, failedCount);

  const landingRows = readAuditShardEvents(projectDir);
  const envelope = {
    batch,
    units: results.map((result) => {
      const landingBranch = result.status === "converged" ? preparedLandingBranch(landingRows, batch, result.unit) : null;
      return {
        ...result,
        bolt_slug: swarmBoltSlug(result.unit),
        ...(landingBranch ? { landing_branch: landingBranch } : {}),
      };
    }),
    converged: convergedCount,
    failed: failedCount,
    merge_failures: mergeFailures,
  };
  console.log(JSON.stringify(envelope, null, 2));
  // Exit 2 signals "the conductor must take the baton" (a unit failed or a merge
  // failed); exit 0 means every claimed unit was genuinely converged and merged.
  process.exit(failedCount > 0 || mergeFailures.length > 0 ? 2 : 0);
}

// --- shared helpers ---------------------------------------------------------

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u !== "");
}

function swarmBoltSlug(unit: string): string {
  const unitNameError = validateUnitName(unit);
  if (unitNameError) fail(unitNameError);
  return boltSlugForUnit(unit);
}

function assertUniqueSwarmBoltSlugs(units: string[]): void {
  const owners = new Map<string, string>();
  for (const unit of units) {
    const boltSlug = swarmBoltSlug(unit);
    const existing = owners.get(boltSlug);
    if (existing && existing !== unit) {
      fail(
        `Units "${existing}" and "${unit}" resolve to the same internal Bolt slug ` +
          `"${boltSlug}". Rename one Unit before starting the autonomous swarm.`,
      );
    }
    owners.set(boltSlug, unit);
  }
}

function currentSwarmAttempt(projectDir: string): SwarmAttemptStamp | null {
  try {
    const stage =
      getField(readStateFile(projectDir), "Current Stage")?.trim() ?? "";
    if (!stage) return null;
    return {
      stage,
      floor: latestMainWorkflowStageRunFloorForProject(projectDir, stage),
    };
  } catch {
    return null;
  }
}

// The branch a Unit's landing goes onto: the one checked out in its repo's main
// checkout when prepare started it, from the newest SWARM_STARTED row naming
// the Unit in this batch. Null for a row that names none (a detached checkout,
// or an earlier release).
// The branch the Unit lands on, as the latest prepare that started it recorded.
function unitLandingBranch(projectDir: string, unit: string): string | null {
  const started = readAuditShardEvents(projectDir).filter((row) => row.event === "SWARM_STARTED" &&
    splitCsv(auditBlockField(row.block, "Unit names") ?? "").includes(unit));
  const latest = latestResumeRow(started) ?? started.at(-1) ?? null;
  return latest === null ? null : auditBlockField(latest.block, "Landing branch");
}

function preparedLandingBranch(rows: readonly AuditShardEvent[], batch: string, unit: string): string | null {
  const started = latestResumeRow(rows.filter((row) => row.event === "SWARM_STARTED" &&
    auditBlockField(row.block, "Batch number") === batch &&
    splitCsv(auditBlockField(row.block, "Unit names") ?? "").includes(unit)));
  return started === null ? null : auditBlockField(started.block, "Landing branch");
}

function preparedSwarmAttempt(
  projectDir: string,
  batch: string,
  unit: string,
  identity: BoltIdentity,
): SwarmAttemptStamp | null {
  const rows = readAuditShardEvents(projectDir);
  const matching = rows.filter((event) => {
    if (event.event !== "SWARM_STARTED") return false;
    if (auditBlockField(event.block, "Batch number") !== batch) return false;
    const units = splitCsv(auditBlockField(event.block, "Unit names") ?? "");
    return units.includes(unit);
  });
  const stamped = matching.filter(
    (event) =>
      auditBlockField(event.block, "Stage") !== null &&
      auditBlockField(event.block, "Run floor") !== null,
  );
  if (stamped.length > 0) {
    stamped.sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return a.timestamp < b.timestamp ? -1 : 1;
      }
      if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
      return a.pos - b.pos;
    });
    const latest = maximalAttemptEvents(stamped);
    const rejection = currentCheckpointRejection(rows, batch, unit,
      latestMainWorkflowStageRunFloorForProject(projectDir, "code-generation"));
    if (rejection && getField(readStateFile(projectDir), "Construction Checkpoints") === "enabled") {
      const started = latestResumeRow(rows.filter((row) =>
        row.event === "BOLT_STARTED" && auditBlockField(row.block, "Bolt slug") === swarmBoltSlug(unit)));
      if (!started || !latest.every((event) =>
        attemptEventDefinitelyBefore(rejection, started) &&
        attemptEventDefinitelyBefore(started, event) &&
        resumedRevision(event, unit) === checkpointRevision(rejection))) {
        return null;
      }
    }
    const stamps = new Map<string, SwarmAttemptStamp>();
    for (const event of latest) {
      const stage = auditBlockField(event.block, "Stage");
      const floor = auditBlockField(event.block, "Run floor");
      if (!stage || !floor) continue;
      stamps.set(`${stage}\0${floor}`, { stage, floor });
    }
    // Same-second starts in different shards are unordered. A shared stamp is
    // harmless; differing stamps fail closed instead of picking by filename.
    if (
      new Set(latest.map((event) => event.shard)).size > 1 &&
      stamps.size !== 1
    ) {
      return null;
    }
    return stamps.values().next().value ?? null;
  }
  return legacyPreparedSwarmAttempt(projectDir, batch, unit, identity);
}

function legacyPreparedSwarmAttempt(
  projectDir: string,
  batch: string,
  unit: string,
  identity: BoltIdentity,
): SwarmAttemptStamp | null {
  const boltSlug = identity.slug;
  const wt = identity.dir;
  const recordPrefix = relativeRecordDir(projectDir);
  const wtState = worktreeStateFilePath(wt, recordPrefix);
  const wtAudit = worktreeAuditFilePath(wt, recordPrefix, projectDir);
  const wtRuntime = worktreeRuntimeGraphPath(wt, recordPrefix);
  if (
    !existsSync(wt) ||
    !isRegularFile(wtState) ||
    !isRegularFile(wtAudit) ||
    !isRegularFile(wtRuntime)
  ) {
    return null;
  }

  let worktreeAudit: string;
  let state: string;
  try {
    worktreeAudit = readFileSync(wtAudit, "utf-8");
    state = readFileSync(wtState, "utf-8");
  } catch {
    return null;
  }
  const fork = findAllEvents(worktreeAudit, "AUDIT_FORKED")
    .filter((event) => auditBlockField(event.block, "Bolt slug") === boltSlug)
    .at(-1);
  const boundaryRaw = fork ? auditBlockField(fork.block, "Fork Boundary") : null;
  const sourceHash = fork ? auditBlockField(fork.block, "Source Audit Hash") : null;
  if (!boundaryRaw || !sourceHash || !/^[0-9]+$/.test(boundaryRaw)) return null;

  const mainDir = auditShardDir(projectDir);
  if (!mainDir) return null;
  const mainShard = join(mainDir, basename(wtAudit));
  let mainBytes: Buffer;
  try {
    mainBytes = readFileSync(mainShard);
  } catch {
    return null;
  }
  const boundary = Number(boundaryRaw);
  if (!Number.isSafeInteger(boundary) || boundary < 0 || mainBytes.length < boundary) {
    return null;
  }
  const frozenBytes = mainBytes.subarray(0, boundary);
  if (createHash("sha256").update(frozenBytes).digest("hex") !== sourceHash) {
    return null;
  }
  const frozenAudit = frozenBytes.toString("utf-8");
  const frozenBlocks = frozenAudit.replace(/\r\n/g, "\n").split(/\n---\n/);
  const legacyStarts: number[] = [];
  const boltStarts: number[] = [];
  const stateForks: number[] = [];
  for (let index = 0; index < frozenBlocks.length; index++) {
    const block = frozenBlocks[index];
    const event = auditBlockField(block, "Event");
    if (
      event === "SWARM_STARTED" &&
      auditBlockField(block, "Batch number") === batch &&
      !auditBlockField(block, "Stage") &&
      !auditBlockField(block, "Run floor") &&
      splitCsv(auditBlockField(block, "Unit names") ?? "").includes(unit)
    ) {
      legacyStarts.push(index);
    }
    if (
      event === "BOLT_STARTED" &&
      auditBlockField(block, "Batch number") === batch &&
      auditBlockField(block, "Bolt slug") === boltSlug
    ) {
      boltStarts.push(index);
    }
    if (
      event === "STATE_FORKED" &&
      auditBlockField(block, "Bolt slug") === boltSlug
    ) {
      stateForks.push(index);
    }
  }
  const hasPreparationSequence = legacyStarts.some((started) =>
    boltStarts.some((bolt) =>
      bolt > started && stateForks.some((forked) => forked > bolt),
    ),
  );
  if (!hasPreparationSequence) return null;

  const stage = getField(state, "Current Stage")?.trim() ?? "";
  if (!stage) return null;
  return {
    stage,
    floor: latestMainWorkflowStageRunFloor(frozenAudit, stage),
  };
}

function currentBranch(projectDir: string): string {
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: projectDir,
    encoding: "utf-8",
  });
  return (r.stdout ?? "main").trim() || "main";
}

// The person asked for files in the main checkout to change while the Units
// are built in parallel ("also fix the typo in the README"): the agent names
// the message they asked in, the tool proves it and records the files with
// their words, and the guard and the landings read that record
// (mainCheckoutChangeAllowed). It reads no words.
function handleAllowChange(rest: string[]): void {
  const { flags, positional } = parseArgs(rest);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  resolveSwarmSelection(projectDir, flags);
  if (positional.length === 0) fail("allow-change requires the files the person asked to change: allow-change <file>... --message <id>");
  if (!flags.message || flags.message === "true") fail("allow-change requires --message <id>: the person's message that asked for the change");
  const state = readStateFile(projectDir);
  if ((getField(state, "Current Stage") ?? "").trim().toLowerCase().replace(/\s+/g, "-") !== "code-generation") {
    fail("Nothing holds a change in the main checkout now: allow-change is for while Code Generation builds the Units in parallel.");
  }
  const held = mainCheckoutHeldByTeam(projectDir);
  if (held !== null) fail(held);
  const paths: string[] = [];
  for (const target of positional) {
    const key = mainCheckoutPathKey(projectDir, target);
    if (key === null) fail(`${target} is not a file in this project.`);
    if (!paths.includes(key)) paths.push(key);
  }
  const marker = readActiveDirectiveMarker(projectDir, state);
  const building = marker?.kind === "invoke-swarm" ? marker.units ?? [] : [];
  const refusal = mainCheckoutChangeRefusal(projectDir, paths, building, (unit) => codeGenerationPlanNamedPaths(projectDir, unit));
  if (refusal !== null) fail(refusal);
  const proof = proveMessage(projectDir, flags.message, "request", { request: true });
  if ("refusal" in proof) fail(proof.refusal);
  const words = personsWordsText(proof.message.words ?? proof.message.text);
  appendAuditEntry("MAIN_CHECKOUT_CHANGE_ALLOWED", {
    Stage: "code-generation",
    "Run floor": mainCheckoutChangeRunFloor(projectDir),
    Paths: JSON.stringify(paths),
    ...(words ? { "Person Reply": words } : {}),
    "Message Id": proof.message.id,
  }, projectDir);
  const why = words ? `because you said: "${quoted(words)}"` : "as you asked in the chat";
  console.log(JSON.stringify({
    allowed: paths,
    // Said once, while a batch is out or after the last landing: the landings or stage completion keep it.
    notice: `${renderChangedPaths(paths)} can change during this Code Generation, ${why}. It is kept.`,
  }));
}

// The person asked this chat to build a side-by-side batch another chat of this
// clone started ("build them here instead"): the agent names the message they
// asked in, the tool proves it and records this chat with their words, and
// `next` hands the batch to this chat from then on (swarmBuildingChat). It
// reads no words. Prepare cannot say it: worktrees it finds in place start no
// new batch row.
function handleTakeOver(rest: string[]): void {
  const { flags } = parseArgs(rest);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  resolveSwarmSelection(projectDir, flags);
  if (!flags.batch || !/^[1-9][0-9]*$/.test(flags.batch)) fail("take-over requires --batch <n>: the batch the person asked to build here");
  const next = aidlcDispatcherInvocation("orchestrate next");
  const chat = hostNamesThisChat(projectDir) ? commandChat(projectDir) : null;
  if (chat === null) {
    fail(`This chat cannot be told apart from the others here, so nothing holds the batch for another one: run \`${next}\` and follow what it returns.`);
  }
  const stage = "code-generation";
  const building = swarmBuildingChat(projectDir, Number(flags.batch), stage);
  if (building === null || building.chat === chat) {
    fail(`Batch ${flags.batch} is not being built from another chat here: run \`${next}\` and follow what it returns.`);
  }
  // The agent has no other place to learn the id: the step names their messages
  // since the other chat last took the build, the only ones that can ask for it.
  if (!flags.message || flags.message === "true") {
    fail(requestMessageStep(projectDir, "take-over requires --message <id>: the person's message that asked to build here.",
      "any", `\`${aidlcDispatcherInvocation("swarm take-over")} --batch ${flags.batch}\``, "", building.since));
  }
  const proof = proveMessage(projectDir, flags.message, "request", { request: true });
  if ("refusal" in proof) fail(proof.refusal);
  if (!messagesSince(readAuditShardEvents(projectDir), building.since).has(flags.message)) {
    fail(requestMessageStep(projectDir, `Message ${flags.message} came before the other chat ` +
      `${building.row.event === "SWARM_TAKEN_OVER" ? "took this build over" : "started this build"}, so it does not ` +
      "ask to build it here now. Run nothing for it here and end your turn.", "any", "the same command", "", building.since));
  }
  const words = personsWordsText(proof.message.words ?? proof.message.text);
  appendAuditEntry("SWARM_TAKEN_OVER", {
    "Batch number": flags.batch,
    Stage: stage,
    "Run floor": latestMainWorkflowStageRunFloorForProject(projectDir, stage),
    Session: chat,
    ...(words ? { "Person Reply": words } : {}),
    "Message Id": proof.message.id,
  }, projectDir);
  console.log(JSON.stringify({ taken_over: Number(flags.batch), message: `Recorded. Run \`${next}\` now: it hands this chat the batch.` }));
}

function fail(msg: string): never {
  console.error(JSON.stringify({ error: msg }));
  process.exit(1);
}

export function main(argv: string[]): void {
  // A turn Claude Code started itself is settled before this command reads a turn.
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  // The subcommand is the first bare token that is NOT a flag NOR a flag's value.
  // Walk argv skipping `--flag value` / `--flag=value` pairs so
  // `--project-dir <path> check ...` and `check --project-dir <path> ...` both
  // resolve to `check`. The handlers re-read every flag from `rest`, and a
  // positional unit (e.g. `check <unit>`) survives in rest.
  let subcommand: string | undefined;
  let subIndex = -1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      if (!a.includes("=") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        i++;
      }
      continue;
    }
    subcommand = a;
    subIndex = i;
    break;
  }
  const rest = subIndex >= 0 ? [...argv.slice(0, subIndex), ...argv.slice(subIndex + 1)] : argv;
  switch (subcommand) {
    case "prepare":
      handlePrepare(rest);
      break;
    case "check":
      handleCheck(rest);
      break;
    case "finalize":
      handleFinalize(rest);
      break;
    case "allow-change":
      handleAllowChange(rest);
      break;
    case "take-over":
      handleTakeOver(rest);
      break;
    default:
      console.error(
        JSON.stringify({
          error: `Unknown subcommand: ${subcommand ?? "(none)"}. Valid: prepare, check, finalize, allow-change, take-over`,
        })
      );
      process.exit(1);
  }
}

if (import.meta.main) main(process.argv.slice(2));
