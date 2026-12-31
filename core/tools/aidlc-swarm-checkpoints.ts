/** Human review of a completed native swarm batch, independent of its driver. */
import { createHash } from "node:crypto";
import { appendAuditEntries, appendAuditEntryUnlocked } from "./aidlc-audit.ts";
import { git, gitKeepsExecutableBit } from "./aidlc-git.ts";
import { personGitNameField } from "./aidlc-git-name.ts";
import {
  autonomyGranted, checkpointRecordForms, loadConstructionEvidence, type ApprovalFindingDispositions,
  type ConstructionEvidence, type RejectedFindingDispositions,
} from "./aidlc-construction-checkpoints.ts";
import { askedQuestionFields, QUESTION_ID_FIELD, questionShows } from "./aidlc-questions.ts";
import { APPROVAL_GATE_CHOICES } from "./aidlc-reply-reader.ts";
import { keepLeftOpenLine } from "./aidlc-review-brief.ts";
import {
  activeIntentUuid,
  approvedConstructionUnits,
  attemptEventDefinitelyBefore,
  auditBlockField,
  authorizedVerificationCommand,
  claimAttemptFields,
  committedTextBytes,
  currentSwarmSourceMergeChain,
  eventMatchesClaimAttempt,
  findStageBySlug,
  getField,
  guardPolicyAcceptsChanges,
  hasUnsafeSingleLineCharacter,
  consumeProtectedQuestion,
  unitPlainName,
  withdrawProtectedQuestions,
  changeRequestWords,
  protectedResponseFields,
  readProtectedResponse,
  protectedReplyFloor,
  requireProtectedResponse,
  protectedTargetDigest,
  mintProtectedQuestion,
  intentRepos,
  addPendingPersonLines,
  isNonAnswer,
  latestMainWorkflowStageRunFloorForProject,
  maximalAttemptEvents,
  ownShardRows,
  parseUnitSourceListing,
  readAuditShardEvents,
  readBaselineSourceSnapshot,
  readCommittedUnitSourceManifest,
  readRegularFileNoFollowOrThrow,
  readStateFile,
  recordAcceptedChanges,
  recordDir,
  recordedSourceListingUnderCurrentBoundary,
  recordFileTargetOrThrow,
  repoDir,
  resolveBoltDag,
  resolveWorkflowSelection,
  renderChangedPaths,
  reviewArtifactFingerprint,
  reviewedSourceEvidencePath,
  sortAttemptEvents,
  sourceClaimCovers,
  sourceListingChangedPaths,
  unitSourceFingerprint,
  validateUnitName,
  withAuditLock,
  workspaceSourceListing,
  type AcceptedChange,
  type AuditShardEvent,
  type WorkspaceSourceListing,
  currentFingerprintForm,
  rawFingerprintForm,
} from "./aidlc-lib.ts";
import { unitSourceStands } from "./aidlc-swarm-source.ts";

export interface SwarmCheckpoint {
  batch: number;
  units: string[];
  fingerprint: string;
  ready: boolean;
  approved: boolean;
  human_required: boolean;
  errors: string[];
  /** Under strict, the batch's files or outputs changed after it was checked:
   *  `ask` then offers Request Changes, so the person always has a way on. */
  changed_after_check: boolean;
  /** The batch was checked with an earlier approved Construction Verification
   *  Command than the one authorized now, and was not approved under it. */
  checked_with_earlier_command: boolean;
  /** The batch is complete and its only errors are the two above: `ask` then
   *  offers Request Changes alone, so it can be sent back and checked again,
   *  even after its source landed and its worktrees were removed. */
  send_back_only: boolean;
  /** Lines for changes kept under a relaxed or off Guard Policy. */
  notices?: string[];
}

const STAGE = "code-generation";
const CHECKPOINT = "swarm-batch";
const hash = (value: unknown): string =>
  `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

function latest(rows: readonly AuditShardEvent[]): AuditShardEvent | null {
  const frontier = maximalAttemptEvents(rows);
  return frontier.length === 1 ? frontier[0] : null;
}

// The files a landing's row names under Landed changes or Settled by hand,
// joined with ", " as aidlc-worktree.ts writes them; null for no field and for
// a row that names some and then " +N more", past which no file can be told
// apart.
function landedNames(value: string | null): Set<string> | null {
  return !value || / \+\d+ more$/.test(value) ? null : new Set(value.split(", "));
}

// Asked only after the commit could not be read, so a commit that is here
// keeps the answer it has.
const commitMissing = (repo: string, oid: string) => /^[0-9a-f]{40,64}$/.test(oid) && git(repo, ["cat-file", "-e", `${oid}^{commit}`]) === null;

// The files a Unit's review saw, from the listing it committed beside the
// manifest: only where finalize converged on the code as reviewed, the bytes
// hash to the review's Unit Source Fingerprint, and the header names the manifest
// the record holds. The caller read that manifest's folder through no link.
// Review rows carry Source Listing only since line endings were read as LF, so
// a row without it can be older, and its listing can name a CRLF file's raw
// bytes, which nothing here can read as it reads files: it does not stand in
// either.
function reviewedListing(
  root: string, unit: string, review: AuditShardEvent, converged: string, landing: { rawBytesSha256: string },
): WorkspaceSourceListing | null {
  const hex = /^sha256:([0-9a-f]{64})$/.exec(auditBlockField(review.block, "Unit Source Fingerprint") ?? "")?.[1];
  if (!hex || auditBlockField(review.block, "Source Fingerprint") !== converged ||
    auditBlockField(review.block, "Source Listing") === null) return null;
  try {
    const bytes = readRegularFileNoFollowOrThrow(
      reviewedSourceEvidencePath(root, unit, STAGE, hex.slice(0, 12)), "Unit reviewed source listing");
    // A checkout with CRLF line endings holds the same listing.
    const text = committedTextBytes(bytes);
    if (![bytes, text].some((form) => createHash("sha256").update(form).digest("hex") === hex)) return null;
    const parsed = parseUnitSourceListing(text.toString("utf-8"));
    if (!parsed || currentFingerprintForm(parsed.manifestSha256) !== landing.rawBytesSha256) return null;
    return parsed.listing;
  } catch {
    return null;
  }
}

// `files` with each file's executable bit as git here compares it: not at all
// where git keeps none. Where it keeps one, a file listed as not executable
// that the landing (`landed`) and this checkout (`here`) both hold as
// executable with the same content reads as executable: a review made on
// Windows lists every file as not executable.
function bitAsGitHere(
  files: ReadonlyMap<string, string>, keepsBit: boolean,
  landed?: ReadonlyMap<string, string>, here?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  return new Map([...files].map(([key, entry]) => {
    const sha = /^100(?:644|755) (\S+)$/.exec(entry)?.[1];
    if (sha === undefined) return [key, entry];
    if (!keepsBit) return [key, `100644 ${sha}`];
    const executable = `100755 ${sha}`;
    return [key, landed?.get(key) === executable && here?.get(key) === executable ? executable : entry];
  }));
}

function locked<T>(
  pd: string,
  fn: (selection: { root: string; intent: string; space: string }) => T extends Promise<unknown> ? never : T,
): T extends Promise<unknown> ? never : T {
  const { intent, space } = resolveWorkflowSelection(pd);
  if (!intent) throw new Error("Swarm checkpoint requires an active intent.");
  const root = recordDir(pd, intent, space);
  if (!root) throw new Error("Swarm checkpoint requires an active intent record.");
  return withAuditLock<T>(pd, () => {
    if (recordDir(pd) !== root) throw new Error("Active intent changed before swarm checkpoint.");
    return fn({ root, intent, space });
  }, intent, space);
}

function snapshot(pd: string, batch: number, requested: string[], stateContent?: string, sharedEvidence?: ConstructionEvidence) {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error("Swarm batch must be a positive integer.");
  if (!Array.isArray(requested) || requested.length === 0 ||
    requested.some((unit) => typeof unit !== "string" || validateUnitName(unit) !== null) ||
    new Set(requested).size !== requested.length) {
    throw new Error("Swarm checkpoint requires a nonempty, duplicate-free unit set.");
  }
  const state = stateContent ?? readStateFile(pd);
  const shared = sharedEvidence
    ? sharedEvidence.state === state && sharedEvidence.root === recordDir(pd)
      ? sharedEvidence : loadConstructionEvidence(pd, state)
    : undefined;
  const dag = shared?.dag ?? resolveBoltDag(pd);
  if (dag.state !== "ok" || !dag.batches[batch - 1]) throw new Error("Swarm batch is not in the authoritative Unit DAG.");
  const inlineApproved = approvedConstructionUnits(pd, state, shared);
  const units = dag.batches[batch - 1].filter((unit) => !inlineApproved.has(unit));
  if (!units.length || units.length !== requested.length || !units.every((unit) => requested.includes(unit))) {
    throw new Error("Swarm checkpoint must name exactly the DAG batch minus approved inline Construction units.");
  }
  const root = recordDir(pd);
  const intent = activeIntentUuid(pd);
  if (!root || !intent) throw new Error("Swarm checkpoint requires an active intent record.");
  const errors: string[] = [];
  // Changes found after the batch was checked: kept under relaxed or off, an
  // error under strict (where they are the only errors, `ask` still asks).
  const acceptsChanges = guardPolicyAcceptsChanges(pd, state);
  const accepted: AcceptedChange[] = [];
  const driftErrors = new Set<string>();
  const sendBackErrors = new Set<string>();
  const changedAfterCheck = (unit: string, error: string, change: Omit<AcceptedChange, "checkpoint" | "stage" | "unit">) => {
    if (acceptsChanges) {
      accepted.push({ checkpoint: "swarm-batch", stage: STAGE, unit, ...change });
      return;
    }
    driftErrors.add(error);
    sendBackErrors.add(error);
    errors.push(error);
  };
  const enabled = getField(state, "Construction Checkpoints") === "enabled" &&
    getField(state, "Construction Iteration") === "stage-major" &&
    getField(state, "Construction Execution") === "swarm";
  if (!enabled) {
    errors.push("Swarm checkpoints require enabled Construction Checkpoints, stage-major iteration, and swarm execution.");
  }
  const unreadable: string[] = [];
  const rows = shared?.rows ?? sortAttemptEvents(readAuditShardEvents(pd, undefined, undefined, unreadable).filter(
    (row) => !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:"),
  ));
  if (unreadable.length) throw new Error("Swarm checkpoint audit evidence is unreadable.");
  // Batches already checked and approved are read with the command the record approved, in this copy or another:
  // only running it needs this copy's approval, and swarm check and finalize ask for that.
  const verificationCommand = shared ? shared.verificationCommand ?? shared.approvedElsewhere
    : authorizedVerificationCommand(pd, state, rows) ?? authorizedVerificationCommand(pd, state, rows, "elsewhere");
  const workflow = shared ? shared.workflow : latest(rows.filter((row) => row.event === "WORKFLOW_STARTED"));
  if (!workflow) errors.push("A current, unambiguous WORKFLOW_STARTED record is required.");
  const floor = latestMainWorkflowStageRunFloorForProject(pd, STAGE, false, undefined, rows);
  if (floor === "unstarted#0" || floor.startsWith("AMBIGUOUS:")) errors.push("Code Generation attempt is missing or ambiguous.");
  const grant = shared ? shared.grant : latest(rows.filter((row) => ["WORKFLOW_STARTED", "AUTONOMY_MODE_SET"].includes(row.event)));
  const humanRequired = !autonomyGranted(state, grant);
  const chain = currentSwarmSourceMergeChain(pd, STAGE, undefined, undefined, shared?.allRows);
  if (chain.state !== "ready") errors.push(`Native swarm source-merge chain is unavailable${chain.state === "invalid" ? `: ${chain.reason}` : "."}`);
  const listing = shared ? shared.listing : workspaceSourceListing(pd);
  if (listing === null) errors.push("Current claimed source cannot be fingerprinted.");
  const definition = findStageBySlug(STAGE);
  if (!definition) throw new Error("Code Generation stage definition is unavailable.");
  const repos = intentRepos(pd);
  const floors: Record<string, string> = {};
  const commandSha256s: Record<string, string> = {};
  // Units checked with an earlier approved command: an already approved batch
  // keeps its approval; any other batch needs the current command.
  const olderCommand = new Set<string>();
  const landings: AuditShardEvent[] = [];
  const evidence = units.map((unit) => {
    const unitFloor = latestMainWorkflowStageRunFloorForProject(pd, STAGE, false, unit, rows);
    floors[unit] = unitFloor;
    if (unitFloor.startsWith("AMBIGUOUS:")) errors.push(`${unit}: current Code Generation attempt is ambiguous.`);
    const native = latest(rows.filter((row) => row.event === "SWARM_UNIT_CONVERGED" &&
      auditBlockField(row.block, "Stage") === STAGE && auditBlockField(row.block, "Unit name") === unit &&
      auditBlockField(row.block, "Run floor") === floor));
    const merged = latest(rows.filter((row) => row.event === "SWARM_SOURCE_MERGED" &&
      auditBlockField(row.block, "Stage") === STAGE && auditBlockField(row.block, "Unit name") === unit &&
      auditBlockField(row.block, "Run floor") === floor));
    if (merged) landings.push(merged);
    const rejection = latest(rows.filter((row) => row.event === "GATE_REJECTED" &&
      (auditBlockField(row.block, "Gate Stages") ?? auditBlockField(row.block, "Stage") ?? "")
        .split(",").map((stage) => stage.trim()).includes(STAGE) &&
      (auditBlockField(row.block, "Unit") === null || auditBlockField(row.block, "Unit") === unit)));
    const commit = native && auditBlockField(native.block, "Source Commit");
    const nativeSource = native && auditBlockField(native.block, "Source Fingerprint");
    commandSha256s[unit] = native ? auditBlockField(native.block, "Command SHA-256") ?? "" : "";
    if (!native || !merged || !commit || !/^[0-9a-f]{40,64}$/.test(commit) ||
      !nativeSource || !/^[0-9a-f]{40,64}$/.test(nativeSource) ||
      auditBlockField(native.block, "Source Freshness Bypass") !== null ||
      auditBlockField(native.block, "Batch number") !== String(batch) ||
      auditBlockField(native.block, "Run floor") !== floor ||
      auditBlockField(merged.block, "Source Commit") !== commit ||
      auditBlockField(merged.block, "Batch number") !== String(batch) ||
      chain.state !== "ready" || !chain.units.has(unit) ||
      (rejection !== null && !attemptEventDefinitelyBefore(rejection, native))) {
      errors.push(`${unit}: current native convergence and its source merge are required.`);
    }
    if (!verificationCommand || !native || !/^[a-f0-9]{64}$/.test(commandSha256s[unit])) {
      errors.push(`${unit}: batch was not checked with the authorized Construction Verification Command.`);
    } else if (commandSha256s[unit] !== verificationCommand.sha256) {
      olderCommand.add(unit);
    }
    const artifact = reviewArtifactFingerprint(pd, definition, unit, {
      boltDag: dag, stateContent: state, requireRequiredArtifacts: true,
    });
    if (artifact === null) errors.push(`${unit}: required Code Generation outputs are missing or unbindable.`);
    // Native finalize already verified this review. Reuse its content bindings;
    // do not run another checker or manufacture another review receipt.
    const review = latest(rows.filter((row) => row.event === "REVIEW_COMPLETED" &&
      auditBlockField(row.block, "Stage") === STAGE && auditBlockField(row.block, "Unit") === unit));
    // The review-receipt rows after this review: what finalize kept under
    // relaxed or off (the review stands for the kept content, and finalize
    // already said so once), and what a later read of the reviews recorded.
    // The review row reaches this audit at merge, after finalize's row, so the
    // two are ordered by time (to the second, so the same second counts), not
    // by position.
    const keptRows = review ? rows.filter((row) => row.event === "CHANGE_ACCEPTED" &&
      auditBlockField(row.block, "Checkpoint") === "review-receipt" &&
      auditBlockField(row.block, "Stage") === STAGE && auditBlockField(row.block, "Unit") === unit &&
      review.timestamp <= row.timestamp) : [];
    // Of those, the ones finalize wrote: in the shard of the Unit's converged
    // row, before it. A row a later review scan wrote (another clone's, or this
    // machine's once its own ignored copies are gone) is no change kept at
    // finalize.
    const keptAtFinalize = native ? keptRows.filter((row) => row.shard === native.shard && row.pos < native.pos) : [];
    const reviewedOrKept = (field: string): string | null => {
      const recorded = review ? currentFingerprintForm(auditBlockField(review.block, field)) : null;
      const kept = latest(keptRows.filter((row) => currentFingerprintForm(auditBlockField(row.block, "Recorded")) === recorded));
      return kept ? currentFingerprintForm(auditBlockField(kept.block, "Current")) : recorded;
    };
    const reviewedArtifact = reviewedOrKept("Artifact Fingerprint");
    let boundArtifact = artifact;
    if (!review || !native || !attemptEventDefinitelyBefore(review, native) ||
      (rejection !== null && !attemptEventDefinitelyBefore(rejection, review)) ||
      !eventMatchesClaimAttempt(pd, review.block, unit) ||
      reviewedOrKept("Source Fingerprint") !== nativeSource ||
      auditBlockField(review.block, "Source Freshness Bypass") !== null ||
      auditBlockField(review.block, "Unit Source Binding Bypass") !== null) {
      errors.push(`${unit}: required outputs no longer match the review verified by native convergence.`);
    } else if (artifact !== null && reviewedArtifact !== artifact) {
      changedAfterCheck(unit, `${unit}: required outputs no longer match the review verified by native convergence.`, {
        changed: null, recorded: reviewedArtifact ?? "", current: artifact,
        notice: `The ${unitPlainName(unit)} Unit's Code Generation documents changed after its batch was checked. Kept them.`,
      });
      if (acceptsChanges) boundArtifact = reviewedArtifact;
    }
    let source: string | null = null;
    try {
      const path = recordFileTargetOrThrow(root, `construction/${unit}/${STAGE}/source-manifest.json`);
      const bytes = readRegularFileNoFollowOrThrow(path, "Swarm Unit source manifest");
      const repo = merged && auditBlockField(merged.block, "Repo");
      if ((repos.length > 0 && (!repo || !repos.includes(repo))) ||
        (repos.length === 0 && repo !== null && repo !== "-")) {
        throw new Error("source merge does not identify the claimed repository");
      }
      if (!commit) throw new Error("immutable reviewed Source Commit is unavailable");
      const sourceRepo = repos.length ? repoDir(pd, repo!) : pd;
      const readAt = (at: string) => readCommittedUnitSourceManifest(sourceRepo, at, repos.length === 0, STAGE, unit, bytes);
      const reviewed = readAt(commit);
      // The reviewed commit stays only where the batch was built, until git
      // prunes it: its landing deletes its ref. Where it is gone, the landing
      // this row names (on every clone) stands in for it where it gives what
      // was reviewed, only for a Unit with no change kept at finalize: nothing
      // recorded shows that a kept Unit's landing is what was kept (git merges
      // a file both sides changed without naming it in Landed changes).
      const landing = merged && auditBlockField(merged.block, "Merge commit");
      const atLanding = review && !reviewed.ok && landing && commitMissing(sourceRepo, commit) ? readAt(landing) : null;
      // currentFingerprintForm maps a review recorded over raw line endings
      // only once the same files were fingerprinted, so it is read after.
      const standsIn = review !== null && keptAtFinalize.length === 0 && atLanding?.ok === true &&
        unitSourceFingerprint(atLanding.listing, atLanding, atLanding.rawBytesSha256) ===
          currentFingerprintForm(auditBlockField(review.block, "Unit Source Fingerprint"));
      // Where it does not, and its manifest checks: what the review saw, from
      // the listing it committed.
      const fromRecord = review && !standsIn && atLanding?.ok && nativeSource
        ? reviewedListing(root, unit, review, nativeSource, atLanding) : null;
      const landed = fromRecord !== null || keptAtFinalize.length === 0 ? atLanding : null;
      const manifest = landed?.ok ? landed : reviewed;
      if (!manifest.ok) throw new Error(manifest.reason);
      if (!review) throw new Error("source manifest or claimed source does not match the native reviewed binding");
      // A Unit finalize kept a change for lands as it was kept, not as reviewed.
      // A list of files changed after that is kept under relaxed or off.
      const bound = unitSourceFingerprint(fromRecord ?? manifest.listing, manifest, manifest.rawBytesSha256);
      const reviewedBinding = currentFingerprintForm(auditBlockField(review.block, "Unit Source Fingerprint"));
      // Without the reviewed commit, where neither the landing nor the review's
      // listing gives what was reviewed, nothing says what changed: the batch
      // reads as it does without it.
      if (!reviewed.ok && bound !== reviewedBinding) throw new Error(reviewed.reason);
      // What the review saw, where a folder has left the source since: the
      // commit's own listing shows that nothing else moved. The batch stays bound
      // to the value it was checked with.
      const seen = keptAtFinalize.length === 0 && bound !== reviewedBinding && nativeSource
        ? reviewedListing(root, unit, review, nativeSource, manifest) : null;
      const before = fromRecord ?? (seen !== null && unitSourceStands(seen, manifest.listing, manifest, () => manifest.listing) ? seen : null);
      if (keptAtFinalize.length === 0 && bound !== reviewedBinding && before === null) {
        const error = "source manifest or claimed source does not match the native reviewed binding";
        if (!acceptsChanges) throw new Error(error);
        changedAfterCheck(unit, `${unit}: ${error}`, {
          changed: null, recorded: reviewedBinding ?? "", current: bound,
          notice: `The ${unitPlainName(unit)} Unit's list of files changed after its batch was checked. Kept them.`,
        });
      }
      const parentClaims = {
        claims: new Set([...manifest.claims].map((key) => repos.length ? `${repo}${key}` : key)),
        prefixes: manifest.prefixes.map((key) => repos.length ? `${repo}${key}` : key),
      };
      const project = (from: ReadonlyMap<string, string>) => repos.length
        ? new Map([...from].map(([key, value]) => [`${repo}${key}`, value]))
        : from;
      if (!listing) throw new Error("claimed source cannot be fingerprinted");
      // The review's own listing stands in where its commit is gone: its files
      // under today's walk, without a whole listing of that moment.
      const projected = fromRecord === null ? project(manifest.listing)
        : recordedSourceListingUnderCurrentBoundary(project(fromRecord), listing, () => null);
      source = unitSourceFingerprint(listing, parentClaims, manifest.rawBytesSha256);
      const checked = unitSourceFingerprint(before === null ? projected : project(before), parentClaims, manifest.rawBytesSha256);
      // Where the review's listing stands in, the files here are compared with
      // it as git here compares their executable bit.
      const keepsBit = fromRecord === null || gitKeepsExecutableBit(sourceRepo);
      const asHere = (files: ReadonlyMap<string, string>, held?: ReadonlyMap<string, string>) =>
        fromRecord === null ? files : bitAsGitHere(files, keepsBit, held, listing);
      const asChecked = asHere(projected, landed?.ok ? project(landed.listing) : undefined);
      const now = unitSourceFingerprint(asHere(listing), parentClaims, manifest.rawBytesSha256);
      // Under strict, the Unit's files as its own landing left them count as
      // checked: the person's git changed them as they landed (a hook, staged
      // or not, a filter), and the landing said so once. A fix staged after
      // their hook refused the landing is part of it too: the row cannot tell
      // it apart. The listing that landing kept reads the files as the
      // checkout does (a filter's commit does not); where it does not read
      // back here, its commit. A change after the landing still stops.
      const asLanded = (): string | null => {
        const kept = merged && auditBlockField(merged.block, "Source Listing");
        const left = kept ? readBaselineSourceSnapshot(pd, STAGE, kept) : null;
        const at = left === null && landing ? readAt(landing) : null;
        const files = left ? recordedSourceListingUnderCurrentBoundary(left, listing) : at?.ok ? project(at.listing) : null;
        return files && unitSourceFingerprint(asHere(files), parentClaims, manifest.rawBytesSha256);
      };
      // And only where that landing settled nothing by hand and names each
      // file that differs: a clash settled by hand, a file git merged from
      // both sides, and an entry from before Settled by hand was written read
      // as before. Landed changes is never cut (landedPathsField in
      // aidlc-worktree.ts joins it with ", "); an entry an earlier release
      // wrote names 20 and then " +N more", past which no file can be told
      // apart, so it reads as before too.
      const namedByTheirGit = (paths: readonly string[]): boolean => {
        const block = merged?.block;
        if (!block || auditBlockField(block, "Settled by hand") !== "-") return false;
        const names = landedNames(auditBlockField(block, "Landed changes"));
        return names !== null && paths.every((path) => names.has(path));
      };
      if (now === unitSourceFingerprint(asChecked, parentClaims, manifest.rawBytesSha256)) source = checked;
      else {
        const claimed = (from: ReadonlyMap<string, string>) =>
          new Map([...from].filter(([key]) => sourceClaimCovers(key, parentClaims)));
        const paths = sourceListingChangedPaths(claimed(asChecked), claimed(asHere(listing)));
        if (!acceptsChanges && asLanded() === now && namedByTheirGit(paths)) source = checked;
        else {
          changedAfterCheck(unit, `${unit}: claimed source differs from the verified native Source Commit`, {
            changed: paths, recorded: checked, current: source,
            notice: `Files from the ${unitPlainName(unit)} Unit changed after its batch was checked: ${renderChangedPaths(paths)}. Kept them.`,
          });
          // Kept: the batch stays bound to the source it was checked with.
          if (acceptsChanges) source = checked;
        }
      }
    } catch (error) {
      errors.push(`${unit}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      unit, kind: dag.unitKinds?.get(unit) ?? null, floor: unitFloor,
      claim: claimAttemptFields(pd, unit), artifact: boundArtifact, source,
      // Native receipt/merge provenance establishes readiness above; the
      // approval binds the reviewed content rather than receipt timestamps.
      reviewer: review ? auditBlockField(review.block, "Reviewer") : null,
      review_verdict: review ? auditBlockField(review.block, "Verdict") : null,
    };
  });
  const [record, olderRecord] = checkpointRecordForms(pd, root);
  const fingerprintFor = (recordPath: string, unitsEvidence: unknown[] = evidence): string => hash({
    version: 1, intent, record: recordPath, batch, units, floor,
    workflow: workflow ? hash(workflow.block) : null, evidence: unitsEvidence,
  });
  const fingerprint = fingerprintFor(record);
  // The same evidence as recorded before (backslashes on Windows, raw line
  // endings in documents) still counts.
  const rawForm = (value: unknown): unknown => typeof value === "string" ? rawFingerprintForm(value) ?? value : value;
  const rawEvidence = (evidence as Array<Record<string, unknown>>).map((entry) =>
    ({ ...entry, artifact: rawForm(entry.artifact), source: rawForm(entry.source) }));
  const olderForms = new Set([
    fingerprintFor(olderRecord), fingerprintFor(record, rawEvidence), fingerprintFor(olderRecord, rawEvidence),
  ]);
  olderForms.delete(fingerprint);
  const isFingerprint = (value: string | null): boolean =>
    value === fingerprint || (value !== null && olderForms.has(value));
  const gate = latest(rows.filter((row) =>
    (row.event === "GATE_APPROVED" || row.event === "GATE_REJECTED") &&
    auditBlockField(row.block, "Checkpoint") === CHECKPOINT &&
    auditBlockField(row.block, "Batch number") === String(batch),
  ));
  const gateApproved = (commandSha256: string | undefined) => gate?.event === "GATE_APPROVED" &&
    commandSha256 !== undefined &&
    auditBlockField(gate.block, "Stage") === STAGE &&
    auditBlockField(gate.block, "Intent") === intent &&
    auditBlockField(gate.block, "Units") === units.join(", ") &&
    isFingerprint(auditBlockField(gate.block, "Fingerprint")) &&
    auditBlockField(gate.block, "Run floor") === floor &&
    auditBlockField(gate.block, "Command SHA-256") === commandSha256 &&
    (auditBlockField(gate.block, "User Input") === "Approve" ||
      auditBlockField(gate.block, "Autonomous") === "true");
  const earlierCommands = new Set(units.filter((unit) => olderCommand.has(unit)).map((unit) => commandSha256s[unit]));
  const keptUnderEarlierCommand = olderCommand.size === units.length && earlierCommands.size === 1 &&
    gateApproved([...earlierCommands][0]);
  const checkedWithEarlierCommand = olderCommand.size > 0 && !keptUnderEarlierCommand;
  if (checkedWithEarlierCommand) {
    for (const unit of units) {
      if (!olderCommand.has(unit)) continue;
      const error = `${unit}: batch was not checked with the authorized Construction Verification Command.`;
      sendBackErrors.add(error);
      errors.push(error);
    }
  }
  const ready = errors.length === 0;
  const changedOnly = !ready && errors.every((error) => driftErrors.has(error));
  const approved = ready && (keptUnderEarlierCommand || gateApproved(verificationCommand?.sha256));
  const result: SwarmCheckpoint = {
    batch, units, fingerprint, ready, approved, human_required: humanRequired, errors, changed_after_check: changedOnly,
    checked_with_earlier_command: checkedWithEarlierCommand,
    send_back_only: !ready && errors.every((error) => sendBackErrors.has(error)),
  };
  return { result, root, intent, rows, floor, floors, enabled, verificationCommand, commandSha256s, accepted, landings };
}

// The lines of kept changes that name only files the landings of this batch
// made on this clone settled by hand: those landings' own lines named them
// here, so the row is written and the line is not said again. A landing made
// on a teammate's clone said its line there, so the kept line is said here.
function retoldByLanding(pd: string, current: ReturnType<typeof snapshot>): Set<string> {
  const settled = current.landings.flatMap((row) => {
    const field = auditBlockField(row.block, "Settled by hand");
    const names = field === "-" ? null : landedNames(field);
    return names === null ? [] : [{ shard: row.shard, names }];
  });
  if (settled.length === 0 || current.accepted.length === 0) return new Set();
  const mine = new Set(ownShardRows(pd).mine.map((row) => row.shard));
  const here = new Set(settled.filter((landing) => mine.has(landing.shard)).flatMap((landing) => [...landing.names]));
  return new Set(current.accepted.filter((change) => change.changed !== null && change.changed.length > 0 &&
    change.changed.every((path) => here.has(path))).map((change) => change.notice));
}

export function resolveSwarmCheckpoint(
  pd: string, batch: number, units: string[], stateContent?: string,
  evidence?: ConstructionEvidence,
): SwarmCheckpoint {
  return locked(pd, () => snapshot(pd, batch, units, stateContent, evidence).result);
}

function approvalTarget(checkpoint: SwarmCheckpoint, commandSha256s: Record<string, string>) {
  return {
    kind: "batch" as const, batch: checkpoint.batch, units: checkpoint.units,
    fingerprint: checkpoint.fingerprint, commandSha256s,
  };
}

export function askSwarmCheckpoint(pd: string, batch: number, units: string[], session: string): SwarmCheckpoint {
  return locked(pd, (selection) => {
    const current = snapshot(pd, batch, units);
    if (!current.enabled) throw new Error("Swarm checkpoints are not enabled for this execution policy.");
    // A complete batch that cannot be approved can still be sent back.
    if (!current.result.ready && !current.result.send_back_only) {
      throw new Error(`Swarm checkpoint is not ready: ${current.result.errors.join(" ")}`);
    }
    const retold = retoldByLanding(pd, current);
    const notices = recordAcceptedChanges(pd, current.accepted).filter((line) => !retold.has(line));
    withdrawProtectedQuestions(pd, session);
    const choices = current.result.ready ? APPROVAL_GATE_CHOICES : ["Request Changes" as const];
    const asked = askedQuestionFields(pd, {
      type: "swarm-batch", shows: questionShows([current.result.fingerprint]), chat: session,
    });
    appendAuditEntryUnlocked("DECISION_RECORDED", {
      Checkpoint: "Swarm Batch Approval", Stage: STAGE, "Batch number": String(batch),
      Units: current.result.units.join(", "), Fingerprint: current.result.fingerprint,
      Session: session, Options: choices.join(","),
      ...asked,
    }, pd, selection.intent, selection.space);
    mintProtectedQuestion(pd, {
      kind: "checkpoint-approval", session, target: approvalTarget(current.result, current.commandSha256s), choices,
    });
    const result = { ...current.result, question_id: asked[QUESTION_ID_FIELD] };
    return notices.length > 0 ? { ...result, notices } : result;
  });
}

function fields(current: ReturnType<typeof snapshot>): Record<string, string> {
  return {
    Checkpoint: CHECKPOINT, Stage: STAGE, "Gate Stages": STAGE,
    "Batch number": String(current.result.batch), Units: current.result.units.join(", "),
    Fingerprint: current.result.fingerprint, Intent: current.intent,
    "Run floor": current.floor, "Run floors": JSON.stringify(current.floors),
    ...(current.verificationCommand ? { "Command SHA-256": current.verificationCommand.sha256 } : {}),
  };
}

function recheck(
  pd: string, batch: number, units: string[], before: ReturnType<typeof snapshot>, root: string, approving = true,
) {
  const after = snapshot(pd, batch, units);
  if ((approving && !after.result.ready) || !after.enabled ||
    before.root !== root || after.root !== root || recordDir(pd) !== root ||
    before.result.fingerprint !== after.result.fingerprint ||
    before.verificationCommand?.sha256 !== after.verificationCommand?.sha256 ||
    before.result.human_required !== after.result.human_required) {
    throw new Error("Swarm checkpoint evidence changed before the decision.");
  }
  return after;
}

// A batch checkpoint's reply the agent names: after a review was requested
// for one of its Units, else after Code Generation started.
function namedReply(pd: string, units: readonly string[], message: string | undefined) {
  return message === undefined ? undefined : { message, floor: protectedReplyFloor(pd, [STAGE], units) };
}

export function approveSwarmCheckpoint(
  pd: string, batch: number, units: string[], reply?: string, session = "",
  findingDispositions?: ApprovalFindingDispositions,
  // The message the agent read the approval from, when it names one.
  message?: string,
): SwarmCheckpoint {
  // The conductor read the person's reply and reports their approval; the
  // receipt records it beside the person's own words from the human-turn hook.
  return locked(pd, (selection) => {
    const current = snapshot(pd, batch, units);
    if (!current.result.ready) throw new Error(`Swarm checkpoint is not ready: ${current.result.errors.join(" ")}`);
    const humanRequired = current.result.human_required || reply !== undefined;
    let theirs: Record<string, string> = {};
    if (humanRequired) {
      requireProtectedResponse(pd, session, {
        kind: "checkpoint-approval", targetDigest: protectedTargetDigest(approvalTarget(current.result, current.commandSha256s)), choice: "Approve",
      }, namedReply(pd, units, message));
      theirs = protectedResponseFields(readProtectedResponse(pd, session));
    } else if (current.result.approved) {
      return current.result;
    }
    const after = recheck(pd, batch, units, current, selection.root);
    const retold = retoldByLanding(pd, after);
    const notices = recordAcceptedChanges(pd, after.accepted).filter((line) => !retold.has(line));
    appendAuditEntryUnlocked("GATE_APPROVED", {
      ...fields(after),
      ...(humanRequired ? { Session: session } : {}),
      ...(humanRequired ? { "User Input": "Approve" } : { Autonomous: "true" }),
      ...theirs,
      ...findingDispositions?.([STAGE], after.result.units, humanRequired ? "person" : "nobody"),
      ...(humanRequired ? personGitNameField(pd) : {}),
    }, pd, selection.intent, selection.space);
    if (humanRequired) consumeProtectedQuestion(pd, session);
    const result = snapshot(pd, batch, units).result;
    // The agent's own approval under Continue automatically goes on, so its
    // lines wait for the reply the person reads; a chat it cannot name hears
    // them from this step as before.
    const kept = !humanRequired && session !== "" && notices.length > 0 &&
      addPendingPersonLines(pd, session, notices, { forReply: true });
    const stage = findStageBySlug(STAGE);
    const leftOpen = humanRequired || stage === undefined
      ? []
      : keepLeftOpenLine(pd, readStateFile(pd), stage, after.result.units, session === "" ? null : session);
    const unsaid = [...(kept ? [] : notices), ...leftOpen];
    return unsaid.length > 0 ? { ...result, notices: unsaid } : result;
  });
}

export function rejectSwarmCheckpoint(
  pd: string, batch: number, units: string[], _reply: string, givenReason: string, session = "",
  message?: string, rejectedFindings?: RejectedFindingDispositions,
): SwarmCheckpoint {
  // The conductor read the person's reply as a change request. The reason is
  // the conductor's --reason when given, otherwise the person's own words.
  return locked(pd, (selection) => {
    const current = snapshot(pd, batch, units);
    if (!current.enabled) throw new Error("Swarm checkpoints are not enabled for this execution policy.");
    requireProtectedResponse(pd, session, {
      kind: "checkpoint-approval", targetDigest: protectedTargetDigest(approvalTarget(current.result, current.commandSha256s)), choice: "Request Changes",
    }, namedReply(pd, units, message));
    const response = readProtectedResponse(pd, session);
    const reason = givenReason.trim() || changeRequestWords(response?.words);
    const userInput = "Request Changes";
    if (isNonAnswer(reason) || reason.length > 8192 || hasUnsafeSingleLineCharacter(reason)) {
      throw new Error("Swarm Request Changes needs what the person asked to change, on one line, in --reason.");
    }
    const after = recheck(pd, batch, units, current, selection.root, false);
    // One decision for the batch: each Unit's row carries it.
    const dispositions = rejectedFindings?.([STAGE], after.result.units);
    const gitName = personGitNameField(pd);
    appendAuditEntries(after.result.units.map((unit) => ({
      eventType: "GATE_REJECTED",
      fields: {
        ...fields(after), Unit: unit, ...claimAttemptFields(pd, unit),
        Session: session,
        "User Input": userInput, Reason: reason, Feedback: reason,
        ...protectedResponseFields(response),
        ...dispositions,
        ...gitName,
      },
    })), pd, selection.intent, selection.space);
    consumeProtectedQuestion(pd, session);
    return snapshot(pd, batch, units).result;
  });
}

/** The person took a side-by-side batch over in the chat they asked in (`aidlc-swarm.ts take-over`). */
const SWARM_TAKEN_OVER = "SWARM_TAKEN_OVER";

/**
 * The chat building a side-by-side batch in this Code Generation attempt: the
 * one named on the latest of its SWARM_STARTED and SWARM_TAKEN_OVER rows on this
 * clone's own shard, with that row, and `since`: whether a row comes after it,
 * so a take-over stands only on what the person said since (a message that
 * asked to build here before the build changed hands again asks nothing now).
 * Null when the latest names none (a host that names no chat, a row from before
 * chats were named) or there is none.
 */
export function swarmBuildingChat(
  projectDir: string, batch: number, stage: string,
): { chat: string; row: AuditShardEvent; since: (row: AuditShardEvent) => boolean } | null {
  try {
    const floor = latestMainWorkflowStageRunFloorForProject(projectDir, stage);
    const rows = ownShardRows(projectDir).mine.filter((row) =>
      (row.event === "SWARM_STARTED" || row.event === SWARM_TAKEN_OVER) &&
      auditBlockField(row.block, "Batch number") === String(batch) &&
      auditBlockField(row.block, "Stage") === stage &&
      auditBlockField(row.block, "Run floor") === floor);
    const latest = rows.at(-1);
    const chat = latest === undefined ? null : auditBlockField(latest.block, "Session");
    if (latest === undefined || !chat) return null;
    // The person sent the landed batch back at its checkpoint: the build it
    // reopens is whichever chat runs it, until a new prepare names one.
    const since = (row: AuditShardEvent): boolean => row.shard === latest.shard && row.pos > latest.pos;
    const reopened = ownShardRows(projectDir).mine.some((row) => since(row) && row.event === "GATE_REJECTED" &&
      auditBlockField(row.block, "Checkpoint") === "swarm-batch" &&
      auditBlockField(row.block, "Batch number") === String(batch) &&
      auditBlockField(row.block, "Stage") === stage && auditBlockField(row.block, "Run floor") === floor);
    return reopened ? null : { chat, row: latest, since };
  } catch {
    return null;
  }
}
