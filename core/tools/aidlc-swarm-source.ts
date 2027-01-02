// aidlc-swarm-source.ts - which files are the person's source while the Units
// are built side by side: the one rule prepare's approval and committed checks,
// each landing's look at the main checkout and the stage's completion read.
//
// AI-DLC's own files are not (an update the person took), and neither are the
// files Git ignores and does not track in the checkout that holds them (a .env,
// a test run's or a dev server's log), nor what such an ignored link leads to:
// no commit holds them and no Unit's checkout gets them.
// The rule applies when listings are compared, never to the walk, so no
// fingerprint, receipt or recorded listing changes. A build in the project
// itself keeps its own compare, `reviewedSourceMoved`, which finalize and the
// landing also read for a review: there an ignored file can be source.
//
// It also answers whether a value recorded before a folder left the source
// still counts (standsByKeptListing for the project's, unitSourceStands for a
// Unit's): it does where the listing kept with it shows that only a rule moved,
// or a folder the person left out themselves since (leftOutInTheirWords).
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { quoted } from "./aidlc-brought-files.ts";
import { humanTurnMintAllowed } from "./aidlc-git-name.ts";
import { theirCallLine } from "./aidlc-source-words.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { listingStands, namesPathOutside } from "./aidlc-source-output-tree.ts";
import {
  type AuditShardEvent,
  type ChangeCheckpoint,
  type ReviewRequestBinding,
  type SourceClaimModel,
  type WorkspaceSourceListing,
  type WorkspaceSourceState,
  aidlcOwnedSourceKey,
  boltWorktreeBaseCommit,
  attemptEventDefinitelyBefore,
  auditBlockField,
  baselineSourceSnapshotMissing,
  committedTextBytes,
  currentFingerprintForm,
  currentSwarmSourceMergeChain,
  currentSwarmSourceOpeningFingerprint,
  entrySkillInvocation,
  filterProducesByKind,
  findStageBySlug,
  freshReviewReceipts,
  gitCommitSourceListing,
  guardPolicyAcceptsChanges,
  intentRepos,
  isAutonomousSwarmStage,
  isLinkTargetListingKey,
  namesSourceCheckout,
  parseSourceListing,
  readAuditShardEvents,
  readBaselineSourceSnapshot,
  readUnitSourceSnapshot,
  readWorkspaceSourceSnapshot,
  recordedSourceListingForCompare,
  recordedSourceListingUnderCurrentBoundary,
  registryExcludedSourceKeys,
  renderChangedPaths,
  renderSourcePathKeys,
  repoDir,
  resolveBoltDag,
  resolveGuardPolicy,
  resolveReviewClass,
  SOURCE_FINGERPRINT_CONDITIONAL_NAMES,
  SOURCE_FINGERPRINT_REGISTRY,
  sortAttemptEvents,
  sourceChangedOutsideAidlc,
  sourceClaimCovers,
  sourceKeysChangedOutsideAidlcSince,
  sourceListingChangedKeys,
  sourcePathIsRegistered,
  sourceSnapshotDir,
  splitSourcePathKey,
  unitPlainName,
  unitSkippedUnits,
  usesStageLevelPerUnitArtifacts,
  withRepoBaselineAdditions,
  workspaceSourceFailureSuffix,
  SOURCE_FINGERPRINT_CONDITIONAL_GLOBS,
  SOURCE_FINGERPRINT_HARD_EXCLUDED_GLOBS,
  filesystemSourceIdentity,
  sourceFingerprintHardExcludedFile,
  sourceGitExclusionPathspecs,
  worktreeSourceExclusionContext,
  writeBaselineSourceSnapshot,
} from "./aidlc-lib.ts";
import { getField, readStateFile } from "./aidlc-record-core.ts";

// Deeper than this, a submodule's paths are asked of nobody and stay source.
const SUBMODULE_DEPTH = 16;

function checkIgnore(checkout: string, paths: readonly string[]): Set<string> | null {
  if (paths.length === 0) return new Set();
  const checked = spawnSync("git", ["-C", checkout, "check-ignore", "-z", "--stdin"], {
    input: `${paths.join("\0")}\0`,
    encoding: "utf-8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  return checked.status === 0 || checked.status === 1
    ? new Set(checked.stdout.split("\0").filter(Boolean))
    : null;
}

function initializedSubmodules(checkout: string): string[] {
  const listed = spawnSync("git", ["-C", checkout, "ls-files", "-z", "--stage"], {
    encoding: "utf-8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  if (listed.status !== 0) return [];
  return listed.stdout.split("\0")
    .filter((record) => record.startsWith("160000 "))
    .map((record) => record.slice(record.indexOf("\t") + 1))
    .filter((path) => existsSync(join(checkout, path, ".git")));
}

// The paths (relative to `checkout`) Git ignores and does not track there, as
// Git reads the person's rules: check-ignore without --no-index never reports a
// path the checkout's own index tracks. A path inside a submodule makes Git
// refuse the whole question, so each submodule is asked its own paths. When Git
// cannot answer, nothing is ignored.
function gitIgnoredPaths(checkout: string, paths: readonly string[], depth = 0): Set<string> {
  const answered = checkIgnore(checkout, paths);
  if (answered !== null) return answered;
  const ignored = new Set<string>();
  const submodules = depth < SUBMODULE_DEPTH ? initializedSubmodules(checkout) : [];
  if (submodules.length === 0) return ignored;
  const own: string[] = [];
  const inside = new Map<string, string[]>();
  for (const path of paths) {
    const submodule = submodules.find((sub) => path.startsWith(`${sub}/`));
    if (submodule === undefined) own.push(path);
    else inside.set(submodule, [...(inside.get(submodule) ?? []), path.slice(submodule.length + 1)]);
  }
  for (const path of checkIgnore(checkout, own) ?? []) ignored.add(path);
  for (const [submodule, nested] of inside) {
    for (const path of gitIgnoredPaths(join(checkout, submodule), nested, depth + 1)) ignored.add(`${submodule}/${path}`);
  }
  return ignored;
}

// The paths among `paths` (relative to `checkout`) that a commit reachable from
// HEAD touched: a file the person tracked, its deletion since committed, which
// the index no longer knows. Null when Git cannot answer.
function trackedInHistory(checkout: string, paths: readonly string[]): Set<string> | null {
  const touched = new Set<string>();
  for (let at = 0; at < paths.length; at += 256) {
    const logged = spawnSync("git", [
      "-C", checkout, "log", "--no-renames", "--format=", "--name-only", "-z", "HEAD", "--",
      ...paths.slice(at, at + 256).map((path) => `:(literal)${path}`),
    ], { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024, timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
    if (logged.status !== 0) return null;
    for (const path of logged.stdout.split("\0")) if (path) touched.add(path.replace(/^\n+/, ""));
  }
  return touched;
}

/**
 * One checkout's live listing without what is not the person's source: the
 * paths Git ignores and does not track there, and what an ignored link leads to
 * outside the project or to nothing (its `@target` keys). A path registered as
 * source in .aidlc-source-paths.json stays, as it does for a Unit's claims.
 * Commit listings are never passed here: they hold only what was tracked.
 */
export function withoutGitIgnored(
  repoDir: string, carriesWorkspaceShell: boolean,
): (listing: ReadonlyMap<string, string>) => Map<string, string> {
  const ignored = new Map<string, boolean>();
  const pathOf = (key: string): string => key.slice(key.indexOf("\0") + 1);
  return (listing) => {
    // What a link leads to is no path of the checkout's: it is never asked of
    // Git, and goes only with its own ignored link.
    const own = [...listing.keys()].filter((key) => !isLinkTargetListingKey(listing, key));
    const unknown = [...new Set(own.map(pathOf))].filter((path) => !ignored.has(path));
    const hits = gitIgnoredPaths(repoDir, unknown);
    for (const path of unknown) {
      ignored.set(path, hits.has(path) && !sourcePathIsRegistered(repoDir, carriesWorkspaceShell, path));
    }
    const ignoredLinks = new Map([...listing].filter(([key, entry]) =>
      entry.startsWith("120000 ") && ignored.get(pathOf(key)) === true));
    return new Map([...listing].filter(([key]) => isLinkTargetListingKey(listing, key)
      ? !isLinkTargetListingKey(ignoredLinks, key)
      : ignored.get(pathOf(key)) !== true));
  };
}

/**
 * The person's source that changed between two listings of the main checkout,
 * rendered `repo/path` and sorted: what withoutGitIgnored leaves out is dropped
 * from both, each key read in its own repo's checkout, and the rest is compared
 * as sourceChangedOutsideAidlc compares it.
 */
export function swarmSourceChanged(
  projectDir: string,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  // Only the keys that changed are asked of Git, with every link, so an ignored
  // link whose own entry did not change still takes its changed targets.
  const asked = new Set(sourceListingChangedKeys(before, after));
  if (asked.size === 0) return [];
  for (const [key, entry] of [...before, ...after]) if (entry.startsWith("120000 ")) asked.add(key);
  const byRepo = new Map<string, Map<string, string>>();
  for (const key of asked) {
    const parsed = splitSourcePathKey(key);
    if (parsed === null) continue;
    const listing = byRepo.get(parsed.repo) ?? new Map<string, string>();
    listing.set(`\0${parsed.path}`, after.get(key) ?? before.get(key) ?? "");
    byRepo.set(parsed.repo, listing);
  }
  const dropped = new Set<string>();
  for (const [repo, listing] of byRepo) {
    const checkout = repo === "" ? projectDir : repoDir(projectDir, repo);
    const kept = withoutGitIgnored(checkout, repo === "")(listing);
    const left = [...listing.keys()].filter((key) => !kept.has(key));
    // A file gone now is asked of Git's history: one the person tracked stays
    // their source, its deletion a change.
    const gone = new Set(left.filter((key) => !after.has(`${repo}${key}`)).map((key) => key.slice(1)));
    const tracked = gone.size === 0 ? new Set<string>() : trackedInHistory(checkout, [...gone]);
    for (const key of left) {
      if (gone.has(key.slice(1)) && (tracked === null || tracked.has(key.slice(1)))) continue;
      dropped.add(`${repo}${key}`);
    }
  }
  const theirs = (listing: ReadonlyMap<string, string>) => new Map([...listing].filter(([key]) => !dropped.has(key)));
  return sourceChangedOutsideAidlc(projectDir, theirs(before), theirs(after));
}

// The same since the listing the last landing kept (`Source Listing` on its
// row); a repo that joined the work since that landing counts from what it held
// when it joined (withRepoBaselineAdditions). Null when no listing was kept or
// it does not read back exactly: the caller then compares fingerprints, unless
// the list is not on this machine (landingListUncheckedLine).
export function swarmSourceChangedSince(
  projectDir: string,
  stageSlug: string,
  landed: { listing?: string; row: AuditShardEvent },
  current: WorkspaceSourceState,
  intent?: string,
  space?: string,
): string[] | null {
  const recorded = landed.listing === undefined
    ? null
    : readBaselineSourceSnapshot(projectDir, stageSlug, landed.listing, intent, space);
  if (recorded === null) return null;
  const joined = withRepoBaselineAdditions(
    projectDir, stageSlug, { state: "ready", listing: recorded }, readAuditShardEvents(projectDir, intent, space),
    landed.row, intent, space,
  );
  const before: WorkspaceSourceListing = recordedSourceListingForCompare(
    projectDir, joined.state === "ready" ? joined.listing : recorded, current, intent, space,
  );
  return swarmSourceChanged(projectDir, before, current.listing);
}

// The Recorded value of the CHANGE_ACCEPTED row written when the work carries on
// without the record of what the stage started from.
export const STAGE_START_UNAVAILABLE = "(stage start unavailable)";

// The record of what a stage started from, when it cannot be read on this
// machine: a copy that is not here (a fresh clone, a teammate's machine) is
// AI-DLC's own lost bookkeeping, so the work carries on under every Guard
// Policy; one that is here and does not match, or that could not be taken,
// carries on unless strict holds it. Stage completion and the swarm's first
// landing both decide here (a record of an earlier release, `legacy`, reaches
// neither: completion skips its check, and a converged Unit is modern
// evidence). The line the person reads when it carries on; null when strict
// holds it. The last landing's list, when it is not here, takes the same line
// (landingListUncheckedLine).
export function stageStartUncheckedLine(
  state: "legacy" | "unbindable" | "invalid" | "missing",
  stageName: string,
  acceptsChanges: boolean,
): string | null {
  return acceptsChanges || state === "missing"
    ? `I couldn't check whether anything else in your project changed during ${stageName}, so I carried on without that check.`
    : null;
}

// Whether the stage's end asks for reviews, of which class, and whether for each
// Unit: asked there (verifyReviewerPrecondition, aidlc-state.ts) and by the line
// that says before what that end will ask (restartAheadLine). Null where it asks
// for none. Interactive directives omit the reviewer when the effective class
// resolves to `none`; their completion path must use that same resolution or it
// asks for a receipt the conductor was explicitly told not to create. Autonomous
// swarm stages are the exception: their declared reviewer is the only pre-merge
// verification inside each Bolt, so caps/overrides do not silence the receipt
// requirement there.
export function stageEndReviews(
  pd: string,
  content: string,
  stage: { slug: string; phase: string; mode?: string; for_each?: string; reviewer?: string; review_class?: "adversarial" | "advisory" },
): { autonomousSwarm: boolean; reviewClass: "adversarial" | "advisory"; perUnit: boolean } | null {
  if (!stage.reviewer) return null; // stage declares no reviewer - nothing to enforce
  const scope = getField(content, "Scope");
  const autonomousSwarm = isAutonomousSwarmStage(pd, content, stage);
  const declared = stage.review_class ?? "adversarial";
  const reviewClass = autonomousSwarm ? declared : resolveReviewClass(declared, scope ?? "", content);
  return reviewClass === "none" ? null
    : { autonomousSwarm, reviewClass, perUnit: stage.for_each === "unit-of-work" && !usesStageLevelPerUnitArtifacts(scope, content) };
}

// The Units whose review the stage's end asks for. A kind-pruned unit with no
// applicable produces[] never receives a stage directive, so it cannot owe a
// review. If every unit is vacuous, no stage-level fallback review is required.
// A unit skipped for this stage (UNIT_SKIPPED) wrote nothing to review, the same way.
export function unitsOwingReview(
  pd: string,
  content: string,
  stage: { slug: string; produces?: string[]; produces_kinds?: Record<string, string[]> },
  resolution: Extract<ReturnType<typeof resolveBoltDag>, { state: "ok" }>,
): string[] {
  const produces = stage.produces ?? [];
  const skipped = unitSkippedUnits(pd, stage.slug, undefined, content);
  return resolution.units.filter(
    (unit) =>
      !skipped.has(unit) &&
      filterProducesByKind(
        stage.produces_kinds,
        produces,
        resolution.unitKinds?.get(unit) ?? null,
      ).length > 0,
  );
}

// What the stage's end meets when it asks whether anything outside the Units
// changed since the stage started: the start's record as it was taken, or why
// that record says nothing. Null where the end does not ask.
export function stageStartCheck(
  stage: { workspace_requires?: boolean },
  receipts: ReturnType<typeof freshReviewReceipts>,
  settledSwarm: boolean,
): "as recorded" | "unbindable" | "invalid" | "missing" | null {
  if (stage.workspace_requires !== true || process.env.AIDLC_SKIP_SOURCE_FRESHNESS === "1" || settledSwarm) return null;
  const { state } = receipts.sourceBaseline;
  return state === "unbindable" || state === "invalid" || state === "missing" ? state : "as recorded";
}

/**
 * Said before the person decides about a plan whose project cannot be read now:
 * it could not be read when Code Generation started either, so the end, or
 * with the Units side by side the first merge, will ask them to restart it. It
 * asks the tests the end and the merge ask, and judges nothing. Null where they
 * will not stop for that, and where one of those tests cannot tell. Only for a
 * start that could not be taken: one that is here and damaged can be put right
 * by a review before then.
 */
export function restartAheadLine(pd: string, sideBySide: boolean): string | null {
  try {
    const stage = findStageBySlug("code-generation");
    const content = readStateFile(pd);
    if (stage === undefined || stageStartUncheckedLine("unbindable", stage.name, guardPolicyAcceptsChanges(pd, content)) !== null) return null;
    const ahead = (when: string): string => `One thing first: I couldn't take a snapshot of your project before ${stage.name} started, so ${when} ` +
      `I'll have to ask you to restart ${stage.name}`;
    if (sideBySide) {
      const opening = currentSwarmSourceOpeningFingerprint(pd, stage.slug);
      if (opening.state !== "invalid" || opening.baseline !== "unbindable") return null;
      return `${ahead("before I merge the first Unit")}${teamGuardPolicyLock(pd, content) === null ? ", or to go ahead without that check" : ""}.`;
    }
    const reviews = stageEndReviews(pd, content, stage);
    const resolution = resolveBoltDag(pd);
    if (
      reviews === null || !reviews.perUnit || resolution.state !== "ok" || unitsOwingReview(pd, content, stage, resolution).length === 0 ||
      // Built side by side, the end does not ask once every Unit is back; whether they are is the end's own to tell.
      (reviews.autonomousSwarm && getField(content, "Construction Iteration")?.trim() !== "unit-major")
    ) return null;
    // The look that has just failed, so the project is not read to its limit again.
    const receipts = freshReviewReceipts(pd, content, stage, { reviewClass: reviews.reviewClass, sourceState: null });
    return stageStartCheck(stage, receipts, false) === "unbindable" ? `${ahead("at its end")}.` : null;
  } catch {
    return null;
  }
}

// Whether what sits at a baseline listing's address (the first 12 hex of the
// listing's sha256, `hash`) is damage the listing that belongs there may
// replace: nothing a record can name, as readSourceSnapshot reads one. That is
// bytes that hash elsewhere (CRLF read as LF), a file that cannot be read, or
// an empty folder, removed here. A whole entry of another listing and a folder
// holding anything are not, and the store says so; a link never reaches here.
// Only writeSourceSnapshot asks, for writeBaselineSourceSnapshot's listings (a
// stage's start, or what a landing or a review left: one file name for one
// listing), so a restart with nothing changed takes its snapshot again there.
export function baselineSnapshotDamaged(path: string, hash: string): boolean {
  try {
    return !createHash("sha256").update(committedTextBytes(readFileSync(path))).digest("hex").startsWith(hash.slice(0, 12));
  } catch {
    if (!lstatSync(path).isDirectory()) return true;
    try {
      rmdirSync(path);
      return true;
    } catch {
      return false;
    }
  }
}

// The list of files the last landing left (`Source Listing` on its row) when
// this machine has no copy of it: AI-DLC's own ignored file, lost on a fresh
// clone or a teammate's machine as the stage-start record is, so the next
// landing and the stage's completion carry on under every Guard Policy with
// that record's line. Null when no list was kept, or it is here: one that does
// not read back keeps the caller's compare.
export function landingListUncheckedLine(
  projectDir: string,
  stageSlug: string,
  landed: { listing?: string },
  intent?: string,
  space?: string,
): string | null {
  return landed.listing !== undefined && baselineSourceSnapshotMissing(projectDir, stageSlug, landed.listing, intent, space)
    ? stageStartUncheckedLine("missing", findStageBySlug(stageSlug)?.name ?? stageSlug, false)
    : null;
}

// A strict Guard Policy a memory layer holds (team.md and its siblings), as the
// person finds it: that file from the project's folder, the same on every
// teammate's machine. `ownStrict`: the work's own setting is strict too, so
// once the team changes its file the work still goes ahead only on the
// person's word. Null when no layer holds it or the policy cannot be read.
export interface TeamGuardPolicyLock {
  file: string;
  ownStrict: boolean;
}

export function teamGuardPolicyLock(
  projectDir: string,
  stateContent?: string | null,
  selection?: { intent?: string; space?: string },
): TeamGuardPolicyLock | null {
  try {
    const resolved = resolveGuardPolicy(projectDir, stateContent, { selection });
    if (resolved.memoryStrict === null) return null;
    return {
      file: relative(projectDir, resolved.memoryStrict.path).split(sep).join("/"),
      ownStrict: resolved.stateValue === "strict",
    };
  } catch {
    return null;
  }
}

// What the person reads when strict holds the work because the record of where
// the stage started cannot be read (stageStartUncheckedLine returned null), at
// stage completion or, with `mergeUnit`, at the first landing: why the check
// cannot run, then each way on from there: the restart, which takes the
// snapshot again (over a damaged one too), and, only at the landing, going
// ahead without the check (completion's message reaches the person as it is,
// with no step for the agent); under the team's lock that offer gives way to
// where they set it.
export function stageStartHeldLine(
  state: "legacy" | "unbindable" | "invalid" | "missing",
  stage: { name: string; slug: string },
  options: { mergeUnit?: string; lock: TeamGuardPolicyLock | null },
): string {
  const unit = options.mergeUnit;
  const merge = unit !== undefined;
  const taken = state !== "unbindable";
  const why = `${merge ? `I can't merge the ${unitPlainName(unit)} Unit yet: your` : "Your"} project is set ` +
    "to check first whether anything else in it changed, and I can't do that check, because " +
    (taken
      ? `I have no usable snapshot of your project from before ${stage.name} started.`
      : `I couldn't take a snapshot of your project before ${stage.name} started.`);
  const restart =
    `You can restart ${stage.name} (${entrySkillInvocation()} --stage ${stage.slug}) so I ${taken ? "take a new one" : "can take one"}`;
  const goAhead = merge && options.lock === null;
  const ways = goAhead ? `${restart}, or tell me to go ahead without the check for this piece of work.` : `${restart}.`;
  const lock = options.lock === null
    ? ""
    : `Your team set this in ${options.lock.file}; once they change it there, tell me and I'll go ahead without the check.`;
  return [why, ways, lock].filter(Boolean).join(" ");
}

// Whether the person's source is as the build last verified it (the last
// landing's listing, else the stage's opening listing): the comparison a landing
// makes; where AI-DLC's own copy of the last landing's listing is not on this
// machine (a clone, a teammate's), from the commits the landings made. A copy
// here that does not read back, or evidence that cannot be read, shows nothing
// unchanged. A stage-start record not here, or after a send-back the listing the
// last landing kept, is lost bookkeeping no commit is read for: `cannot-tell`.
export function swarmSourceUnchangedInStage(
  projectDir: string,
  slug: string,
  current: WorkspaceSourceState,
): SwarmSourceInStage {
  try {
    const chain = currentSwarmSourceMergeChain(projectDir, slug);
    if (chain.state === "ready") {
      const files = swarmSourceChangedSince(projectDir, slug, chain, current);
      if (files !== null) return files.length === 0 ? { state: "unchanged", since: chain.row } : { state: "changed", files };
      return chain.listing !== undefined && baselineSourceSnapshotMissing(projectDir, slug, chain.listing)
        ? sourceSinceLandedCommits(projectDir, slug, chain.row, current)
        : { state: "changed" };
    }
    if (chain.state !== "none") return { state: "changed" };
    const opening = currentSwarmSourceOpeningFingerprint(projectDir, slug);
    if (opening.state === "invalid" ? opening.baseline === "missing" : opening.listing === undefined &&
      opening.keptListing !== undefined && baselineSourceSnapshotMissing(projectDir, slug, opening.keptListing)) {
      return { state: "cannot-tell" };
    }
    if (opening.state !== "ready" || opening.listing === undefined) return { state: "changed" };
    const files = swarmSourceChanged(
      projectDir,
      recordedSourceListingUnderCurrentBoundary(opening.listing, current.listing),
      current.listing,
    );
    return files.length === 0 ? { state: "unchanged", since: null } : { state: "changed", files };
  } catch {
    return { state: "changed" };
  }
}

// `unchanged` since the landing `since` (null: the stage start); `changed`, the
// compare's `files`, none when nothing could show them unchanged; `cannot-tell`.
export type SwarmSourceInStage =
  | { state: "unchanged"; since: AuditShardEvent | null }
  | { state: "changed"; files?: string[] }
  | { state: "cannot-tell" };

// What the landings left, from their commits: each repository's last landing in
// the attempt of `landing`, up to it, compared as the listing is on the files a
// commit holds; a change there is `changed`. Else anything no commit answers for
// is `cannot-tell`: a repository not landed yet, a commit this clone lacks or
// cannot read (on Windows, a file named like a device), the workspace root of
// several repositories, what a tracked link leads to, a recorded checkout.
function sourceSinceLandedCommits(
  projectDir: string, slug: string, landing: AuditShardEvent, current: WorkspaceSourceState,
): SwarmSourceInStage {
  const floor = auditBlockField(landing.block, "Run floor");
  const landings = readAuditShardEvents(projectDir).filter((row) =>
    row.event === "SWARM_SOURCE_MERGED" && auditBlockField(row.block, "Stage") === slug &&
    auditBlockField(row.block, "Run floor") === floor &&
    ((row.shard === landing.shard && row.pos === landing.pos) || attemptEventDefinitelyBefore(row, landing)));
  const repos = intentRepos(projectDir);
  const before: WorkspaceSourceListing = new Map();
  const answered = new Set<string>();
  for (const repo of repos.length === 0 ? [""] : repos) {
    const row = sortAttemptEvents(landings.filter((merge) => auditBlockField(merge.block, "Repo") === (repo || "-"))).at(-1);
    const commit = row === undefined ? null : auditBlockField(row.block, "Merge commit");
    const left = commit === null ? null : landedCommitListing(repo === "" ? projectDir : repoDir(projectDir, repo), commit, repo === "");
    if (left === null) continue;
    for (const [key, entry] of left) before.set(`${repo}${key}`, entry);
    answered.add(repo);
  }
  const answers = (key: string): boolean => {
    const parsed = splitSourcePathKey(key);
    return parsed !== null && answered.has(parsed.repo) && !isLinkTargetListingKey(current.listing, key) &&
      !(parsed.repo === "" && namesSourceCheckout(parsed.path));
  };
  const theirs = (listing: ReadonlyMap<string, string>) => new Map([...listing].filter(([key]) => answers(key)));
  const files = swarmSourceChanged(
    projectDir, recordedSourceListingForCompare(projectDir, theirs(before), current), theirs(current.listing),
  );
  if (files.length > 0) return { state: "changed", files };
  return repos.length === 0 && answered.has("") && [...current.listing.keys()].every(answers)
    ? { state: "unchanged", since: landing }
    : { state: "cannot-tell" };
}

// One read per commit in a process: a batch's Units and each one's two checks
// ask for the same landing, and a commit's files do not change.
const landedCommitListings = new Map<string, WorkspaceSourceListing | null>();

function landedCommitListing(checkout: string, commit: string, root: boolean): WorkspaceSourceListing | null {
  const key = `${checkout}\0${commit}`;
  if (!landedCommitListings.has(key)) {
    try {
      landedCommitListings.set(key, gitCommitSourceListing(checkout, commit, root));
    } catch {
      landedCommitListings.set(key, null);
    }
  }
  return landedCommitListings.get(key) ?? null;
}

/**
 * Whether source moved since `reviewed` (the listing a review's request kept)
 * in more than files Git ignores and HEAD does not track, such as a test run's
 * output: the gate's own rule (sourceKeysChangedOutsideAidlcSince), with
 * AI-DLC's own files still counted. A listing that is missing or cannot be kept
 * counts as moved. `listing` names the kept copy, which a verdict records.
 */
export function reviewedSourceMoved(
  dir: string,
  stage: string,
  reviewed: WorkspaceSourceListing | null,
  current: WorkspaceSourceState,
  intent?: string,
  space?: string,
): { moved: boolean; listing?: string } {
  if (reviewed === null) return { moved: true };
  let listing: string;
  try {
    listing = writeBaselineSourceSnapshot(dir, stage, reviewed, intent, space);
  } catch {
    return { moved: true };
  }
  const counted = sourceKeysChangedOutsideAidlcSince(dir, stage, listing, current, [], null);
  const owned = aidlcOwnedSourceKey(dir);
  const moved = counted === null || counted.size > 0 || [...sourceListingChangedKeys(reviewed, current.listing)].some(owned);
  return { moved, listing };
}

/**
 * Whether the project's recorded value stands by the listing kept with it,
 * against the source this process walked (listingStands), read once per value.
 * Null where none is here or it does not read back. A listing with a link in it
 * may name what lies behind the link as an earlier release did, so where such a
 * one does not stand the caller's own compare still decides.
 */
export function standsByKeptListing(
  walked: { projectDir: string; listing: WorkspaceSourceListing; stands: Map<string, boolean> } | undefined,
  recorded: string,
): boolean | null {
  if (walked === undefined) return null;
  const known = walked.stands.get(recorded);
  if (known !== undefined) return known;
  const kept = keptListing(walked.projectDir, recorded, walked.listing);
  if (kept === null) return null;
  const stands = listingStands(kept, walked.listing, () => kept);
  if (!stands && [...kept.values()].some((entry) => entry.startsWith("120000 "))) return null;
  walked.stands.set(recorded, stands);
  return stands;
}

// The listing kept for a project's value: a plan's lies under Code Generation, a
// review request's under its own stage, and the value names neither. Read whole
// only where it names a path `current` lacks: without one nothing left the
// source since, and an empty listing says so.
function keptListing(
  projectDir: string, recorded: string, current: WorkspaceSourceListing,
): WorkspaceSourceListing | null {
  const dir = sourceSnapshotDir(projectDir, "code-generation");
  let stages: string[] = [];
  try {
    if (dir !== null) stages = readdirSync(dirname(dir));
  } catch {
    // None kept there; an earlier release's place is still read below.
  }
  for (const stage of new Set(["code-generation", ...stages])) {
    const kept = readWorkspaceSourceSnapshot(projectDir, stage, recorded, (text) =>
      namesPathOutside(text, current) ? parseSourceListing(text) : new Map());
    if (kept !== null) return kept;
  }
  return null;
}

/**
 * Whether a Unit's recorded value stands: its own listing (`files`, which that
 * value is the sum of), less what today's walk leaves out, is what the Unit
 * claims today. `then` is the whole listing of the record's own moment, null
 * where none is here.
 */
export function unitSourceStands(
  files: WorkspaceSourceListing,
  current: ReadonlyMap<string, string>,
  claims: SourceClaimModel,
  then: () => ReadonlyMap<string, string> | null,
  theirs?: (key: string) => boolean,
): boolean {
  return listingStands(files, current, then, (key) => sourceClaimCovers(key, claims), theirs);
}

/**
 * Which paths of a listing kept with one approval are no change to it because
 * the person said since that their folder is not their code. A CHANGE_ACCEPTED
 * row says so (aidlc-source-list.ts writes it): it names that approval, the
 * message they said it in and the folder, and the list has to leave the folder
 * out still. An entry someone wrote into the list by hand has no such row, so
 * its files are named as any other change is. A row speaks for no other approval,
 * and where the row that gave this one is not found (`given`) none speaks for it.
 * No other row at these two checkpoints carries a message; one that comes to
 * could speak only for paths under its own Changed that the list leaves out.
 */
export function leftOutInTheirWords(
  projectDir: string,
  approval: { checkpoint: ChangeCheckpoint; stage: string; unit: string | null; given: AuditShardEvent | null | undefined },
  rows: readonly AuditShardEvent[],
  recorded: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): (key: string) => boolean {
  const { checkpoint, stage, unit, given } = approval;
  const folders = !given ? [] : rows.filter((row) =>
    row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Message Id") !== null &&
    auditBlockField(row.block, "Checkpoint") === checkpoint && auditBlockField(row.block, "Stage") === stage &&
    (auditBlockField(row.block, "Unit") ?? null) === unit && attemptEventDefinitelyBefore(given, row),
  ).map((row) => auditBlockField(row.block, "Changed") as string);
  if (folders.length === 0) return () => false;
  const left = registryExcludedSourceKeys(projectDir, [...recorded.keys()].filter((key) => !current.has(key)));
  return (key) => {
    if (!left.has(key)) return false;
    const path = renderChangedPaths(renderSourcePathKeys([key]));
    return folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  };
}

/**
 * The whole project's listing of a reviewed Unit's own moment, from the review's
 * row: the one the verdict kept, which proves itself by its sum, else the one the
 * request kept under its value, cut from the same walk as the Unit's files. A
 * verdict taken over source that moved since its request keeps none of its own.
 */
export function reviewedWholeListing(projectDir: string, stageSlug: string, block: string): WorkspaceSourceListing | null {
  const verdict = auditBlockField(block, "Source Listing");
  const request = auditBlockField(block, "Source Fingerprint");
  return (verdict === null ? null : readBaselineSourceSnapshot(projectDir, stageSlug, verdict)) ??
    (request === null ? null : readWorkspaceSourceSnapshot(projectDir, stageSlug, request));
}

/** unitSourceStands for the value a review's request recorded: the request kept both listings from its one walk. */
export function requestedUnitSourceStands(
  projectDir: string,
  stageSlug: string,
  unit: string,
  request: Pick<ReviewRequestBinding, "sourceFingerprint" | "unitSourceFingerprint">,
  current: WorkspaceSourceState | null,
  manifest: SourceClaimModel & { rawBytesSha256: string },
): boolean {
  const { sourceFingerprint, unitSourceFingerprint } = request;
  if (unitSourceFingerprint === null || current === null) return false;
  const kept = readUnitSourceSnapshot(projectDir, stageSlug, unit, unitSourceFingerprint);
  if (kept === null || currentFingerprintForm(kept.manifestSha256) !== manifest.rawBytesSha256) return false;
  return unitSourceStands(kept.listing, current.listing, manifest, () =>
    sourceFingerprint === null ? null : readWorkspaceSourceSnapshot(projectDir, stageSlug, sourceFingerprint));
}

// A tracked file under build/, dist/ and the like is the person's code, though
// the boundary leaves those folders out as build output: a Source Commit keeps
// HEAD's copy of it, so a Unit's change there would land as nothing, or, once
// committed, land with no review having seen it. The check
// (and so finalize, which runs it) and the landing ask the shape the Source
// Commit is made from and refuse while the worktree can still keep the change.
// The throwaway index starts from a copy of the worktree's own, as `git status`
// would: a file nobody touched is not hashed again, and a file the Unit added
// with `git add -f` is seen.

const CONDITIONAL_PATHSPECS = SOURCE_FINGERPRINT_CONDITIONAL_NAMES.map((name) => `:(glob)**/${name}/**`);
const GIT_BUFFER = 512 * 1024 * 1024;

/**
 * The files the Source Commit's shape (shapeSourceSnapshotIndex, which owns the
 * list it resets) would put back to HEAD under a conditional name although the
 * index at `indexFile` has them changed against `landsFrom`, or added: generated
 * output is normally untracked, so such a file is the Unit's work. What another
 * rule leaves out (AI-DLC's own paths, a registry exclude, a .NET or dependency
 * output, a file excluded by name) is that rule's. `claimedUntracked` are the
 * untracked files there that count as the Unit's; false where the index is a
 * commit's, so every added file counts. Null where the boundary cannot be read.
 */
function droppedUnderBoundary(
  worktree: string,
  indexFile: string,
  landsFrom: string,
  claimedUntracked: readonly string[] | false,
): string[] | null {
  const context = existsSync(join(worktree, ".aidlc", "worktree-meta.json")) ? worktreeSourceExclusionContext(worktree) : undefined;
  if (context === null) return null;
  const carriesShell = context?.carriesWorkspaceShell ?? true;
  const identity = filesystemSourceIdentity(worktree, carriesShell);
  if (identity === null) return null;
  const otherRules = [
    ...sourceGitExclusionPathspecs(carriesShell, worktree),
    ...[...new Set(identity.harnessShellDirs)].sort().map((path) => `${path}/`),
    ...SOURCE_FINGERPRINT_HARD_EXCLUDED_GLOBS,
  ];
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const listed = (args: string[], specs: string[], gitEnv: NodeJS.ProcessEnv = env) => {
    const run = spawnSync("git", ["-C", worktree, ...args, "-z", "--", ...specs],
      { env: gitEnv, encoding: "utf-8", maxBuffer: GIT_BUFFER, timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
    return run.status === 0 ? run.stdout.split("\0").filter(Boolean) : null;
  };
  const changed = (specs: string[], filter: string) =>
    listed(["diff", "--cached", "--name-only", "--no-renames", `--diff-filter=${filter}`, landsFrom], specs);
  // A link itself named build, dist and the like is a boundary the walk stops
  // at, and the shape puts it back to HEAD too (excludedSymlinkPathspecs).
  const links = identity.excludedSymlinkPathspecs.filter((spec) =>
    (SOURCE_FINGERPRINT_CONDITIONAL_NAMES as readonly string[]).includes(spec.slice(spec.lastIndexOf("/") + 1)));
  const conditional = changed([...SOURCE_FINGERPRINT_CONDITIONAL_GLOBS, ...links], "MDT");
  const added = changed([...SOURCE_FINGERPRINT_CONDITIONAL_GLOBS, ...links], "A");
  // An untracked Git repository is listed as `dir/`, where `add -A` stages `dir`.
  const untracked = claimedUntracked === false ? [] : listed(["ls-files", "--others", "--exclude-standard"], SOURCE_FINGERPRINT_CONDITIONAL_GLOBS,
    Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "GIT_INDEX_FILE")))?.map((path) => path.replace(/\/$/, "")) ?? null;
  const otherwise = changed(otherRules, "ADMT");
  if (conditional === null || added === null || untracked === null || otherwise === null) return null;
  const output = new Set(untracked.filter((path) => !(claimedUntracked || []).includes(path)));
  const ruled = new Set(otherwise);
  const outputs = identity.excludedOutputPathspecs.map((spec) => spec.replace(":(top,literal)", ""));
  return [...conditional, ...added.filter((path) => !output.has(path))].sort().filter((path) =>
    !ruled.has(path) && !sourceFingerprintHardExcludedFile(path.slice(path.lastIndexOf("/") + 1)) &&
    ![...outputs, ...identity.registeredSnapshotPaths].some((entry) => path === entry || path.startsWith(`${entry}/`)));
}

/**
 * The tracked files under those folders that `worktree` changed against
 * `landsFrom`: the commit the Unit started from at the check (unitStartCommit),
 * the Source Commit at a landing. `claims` is the Unit's source manifest: an
 * untracked file it names by name counts as the Unit's, where other untracked
 * files there are build output. `beforeSourceCommit` is the check's: HEAD is
 * compared too, as the Source Commit will take those folders from it.
 */
export function sourceBoundaryDroppedTrackedPaths(
  worktree: string,
  landsFrom = "HEAD",
  claims: SourceClaimModel | null = null,
  beforeSourceCommit = false,
): { paths: string[] } | { error: string } {
  const indexFile = join(tmpdir(), `aidlc-source-dropped-${process.pid}-${randomUUID().slice(0, 8)}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const git = (args: string[], gitEnv: NodeJS.ProcessEnv = env, input?: string) =>
    spawnSync("git", ["-C", worktree, ...args], { env: gitEnv, encoding: "utf-8", maxBuffer: GIT_BUFFER, input, timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  const failed = (step: string, run: ReturnType<typeof git>) =>
    ({ error: `${step}: ${(run.stderr || run.stdout || `exit ${run.status}`).trim().split("\n")[0]}` });
  const shaped = (claimedUntracked: readonly string[] | false) => {
    const shape = droppedUnderBoundary(worktree, indexFile, landsFrom, claimedUntracked);
    return shape === null
      ? { error: `the worktree's code could not be read the way a landing reads it${workspaceSourceFailureSuffix()}` }
      : { paths: shape };
  };
  try {
    const untracked = git(["ls-files", "-z", "--others", "--exclude-standard", "--", ...CONDITIONAL_PATHSPECS], process.env);
    if (untracked.status !== 0) return failed("Git could not list the worktree's new files", untracked);
    // Only a file the manifest names counts: a folder entry claims what the
    // Unit wrote as code, and build output a build writes into it stays out.
    const claimed = claims === null ? [] : untracked.stdout.split("\0")
      .filter((path) => path !== "" && claims.claims.has(`\0${path}`));
    const own = git(["rev-parse", "--path-format=absolute", "--git-path", "index"], process.env);
    const ownIndex = own.status === 0 ? own.stdout.trim() : "";
    const ownStat = ownIndex === "" ? undefined : statSync(ownIndex, { throwIfNoEntry: false });
    if (ownStat !== undefined) copyFileSync(ownIndex, indexFile);
    else {
      const seeded = git(["read-tree", "HEAD"]);
      if (seeded.status !== 0) return failed("Git could not read the worktree's HEAD", seeded);
    }
    // assume-unchanged, or skip-worktree over a file that is on disk, would
    // hide an edit from `add -A`, and the Source Commit, read from HEAD, keeps
    // neither bit. Entered again without their file times, those entries are
    // read again, as a same-size edit in the second they were written would
    // otherwise pass. A skip-worktree file a sparse checkout left off disk stays.
    const flags = git(["ls-files", "-s", "-v", "-z", "--", ...CONDITIONAL_PATHSPECS]);
    if (flags.status !== 0) return failed("Git could not read the worktree's index", flags);
    const hidden = flags.stdout.split("\0").filter((entry) => entry.length > 2).filter((entry) =>
      /[a-z]/.test(entry[0]) || (entry[0] === "S" && existsSync(join(worktree, entry.slice(entry.indexOf("\t") + 1)))));
    if (hidden.length > 0) {
      const shown = git(["update-index", "-z", "--index-info"], env, hidden.map((entry) => `${entry.slice(2)}\0`).join(""));
      if (shown.status !== 0) return failed("Git could not read the worktree's index", shown);
    }
    // Git reads an entry as new as its index again (a same-second edit keeps
    // size and time), so the copy keeps the time of the index it copies.
    if (ownStat !== undefined) utimesSync(indexFile, ownStat.atime, ownStat.mtime);
    // Only those folders matter here: the rest of the worktree is the review's.
    // `add` refuses a pathspec nothing matches, so only the names there are.
    const there = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...CONDITIONAL_PATHSPECS]);
    if (there.status !== 0) return failed("Git could not list the worktree's files", there);
    const present = CONDITIONAL_PATHSPECS.filter((_, at) => there.stdout.split("\0").some((path) =>
      `/${path}`.includes(`/${SOURCE_FINGERPRINT_CONDITIONAL_NAMES[at]}/`)));
    // A sparse checkout's add skips files outside its cone without a word.
    const sparse = git(["config", "--type=bool", "core.sparseCheckout"], process.env).stdout.trim() === "true";
    const linked = git(["ls-files", "-s", "-z", "--", ...SOURCE_FINGERPRINT_CONDITIONAL_NAMES.map((name) => `:(glob)**/${name}`)]);
    if (linked.status !== 0) return failed("Git could not list the worktree's files", linked);
    const links = linked.stdout.split("\0").filter((entry) => entry.startsWith("120000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1))
      .filter((path) => (SOURCE_FINGERPRINT_CONDITIONAL_NAMES as readonly string[]).includes(path.slice(path.lastIndexOf("/") + 1)))
      .map((path) => `:(top,literal)${path}`);
    const specs = [...present, ...links];
    const staged = specs.length === 0 ? null : git(["add", "-A", ...(sparse ? ["--sparse"] : []), "--", ...specs]);
    if (staged && staged.status !== 0) return failed("Git could not read the worktree's files", staged);
    const inWorktree = shaped(claimed);
    if ("error" in inWorktree) return inWorktree;
    const untouched = checkOutAs(worktree, landsFrom, inWorktree.paths);
    if ("error" in untouched) return untouched;
    const paths = new Set(inWorktree.paths.filter((path) => !untouched.paths.has(path)));
    if (beforeSourceCommit && landsFrom !== "HEAD") {
      // The Source Commit finalize makes takes these folders from HEAD, so what
      // the Unit committed there counts even where the worktree was put back. A
      // landing takes its Source Commit as it is, and HEAD no longer matters.
      const seeded = git(["read-tree", "HEAD"]);
      if (seeded.status !== 0) return failed("Git could not read the worktree's HEAD", seeded);
      const committed = shaped(false);
      if ("error" in committed) return committed;
      for (const path of committed.paths) paths.add(path);
    }
    return { paths: [...paths].sort() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(indexFile, { force: true });
  }
}

/**
 * Of `paths`, the files whose bytes and mode on disk are what Git would check
 * out from `commit`, though a line-ending rule or a filter hashes them
 * otherwise. Only a path some conversion applies to can be one, and those are
 * checked out together into a throwaway folder, the person's filters and all.
 */
function checkOutAs(worktree: string, commit: string, paths: readonly string[]): { paths: Set<string> } | { error: string } {
  const untouched = new Set<string>();
  if (paths.length === 0) return { paths: untouched };
  const git = (args: string[], input?: string, gitEnv: NodeJS.ProcessEnv = process.env) =>
    spawnSync("git", ["-C", worktree, ...args], { env: gitEnv, maxBuffer: GIT_BUFFER, input, timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  const setting = (key: string) => git(["config", "--type=bool", key]).stdout.toString().trim();
  const autocrlf = git(["config", "core.autocrlf"]).stdout.toString().trim().toLowerCase();
  const converts = autocrlf === "true" || autocrlf === "input";
  const attributes = git(["check-attr", "-z", "--stdin", "text", "eol", "filter", "ident", "working-tree-encoding"],
    paths.map((path) => `${path}\0`).join(""));
  if (attributes.status !== 0) return { error: `Git could not read the worktree's attributes: ${attributes.stderr.toString().trim()}` };
  const converted = new Set<string>();
  const fields = attributes.stdout.toString().split("\0");
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [path, value] = [fields[at], fields[at + 2]];
    if (converts || (value !== "unspecified" && value !== "unset")) converted.add(path);
  }
  const candidates = paths.filter((path) => converted.has(path) && lstatSync(join(worktree, path), { throwIfNoEntry: false })?.isFile());
  if (candidates.length === 0) return { paths: untouched };
  // Windows keeps no executable bit, whatever core.fileMode says.
  const fileMode = process.platform !== "win32" && setting("core.fileMode") !== "false";
  const out = join(tmpdir(), `aidlc-source-checkout-${process.pid}-${randomUUID().slice(0, 8)}`);
  const indexFile = `${out}.index`;
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    if (git(["read-tree", commit], undefined, env).status !== 0) return { paths: untouched };
    const entries = git(["ls-files", "-s", "-z"], undefined, env).stdout.toString().split("\0");
    const modes = new Map(entries.filter(Boolean).map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, 6)]));
    const present = candidates.filter((path) => modes.get(path)?.startsWith("100"));
    const written = git(["checkout-index", "-z", "--stdin", `--prefix=${out}/`], present.map((path) => `${path}\0`).join(""), env);
    if (written.status !== 0) return { paths: untouched };
    for (const path of present) {
      try {
        if (Buffer.compare(readFileSync(join(out, path)), readFileSync(join(worktree, path))) !== 0) continue;
        const executable = (lstatSync(join(worktree, path)).mode & 0o111) !== 0;
        if (!fileMode || (modes.get(path) === "100755") === executable) untouched.add(path);
      } catch { /* Not checked out, so not shown untouched. */ }
    }
    return { paths: untouched };
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(indexFile, { force: true });
  }
}

/** The line a refused check or landing says when that comparison itself failed. */
export function droppedTrackedPathsUnknown(worktree: string, error: string): string {
  return (
    `could not check whether the Unit's changes under build/, dist/ and the like would land (${error}). ` +
    `The worktree ${worktree} is kept as it is; put right what that names, then run this again`
  );
}

/**
 * The commit a Unit's worktree started from: the base prepare recorded, or,
 * where the worktree has since taken in more of the branch it lands on
 * (prepare's approval transfer may fast-forward a kept worktree; the Unit may
 * merge it in), the commit it shares with that branch. The branch is read in
 * the worktree, which shares its repository's branches: the project folder may
 * be no repository at all, its code in one beside the records. Never the
 * project checkout's HEAD as such: the person may have another branch out.
 */
export function unitStartCommit(projectDir: string, worktree: string, landingBranch: string | null = null): string {
  const git = (cwd: string, args: string[]) => {
    const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
    return run.status === 0 ? run.stdout.trim() : "";
  };
  const recorded = boltWorktreeBaseCommit(worktree);
  const tip = landingBranch === null ? "" : git(worktree, ["rev-parse", "--verify", "-q", `refs/heads/${landingBranch}^{commit}`]);
  const shared = tip === "" ? "" : git(worktree, ["merge-base", "HEAD", tip]);
  if (recorded !== null && git(worktree, ["cat-file", "-t", recorded]) === "commit") {
    const later = shared !== "" && shared !== recorded &&
      spawnSync("git", ["-C", worktree, "merge-base", "--is-ancestor", recorded, shared], { timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS }).status === 0;
    return later ? shared : recorded;
  }
  if (shared !== "") return shared;
  const projectHead = git(projectDir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const checkout = projectHead === "" ? "" : git(worktree, ["merge-base", "HEAD", projectHead]);
  return checkout === "" ? "HEAD" : checkout;
}

const SHOWN_PATHS = 10;
const shownPaths = (paths: readonly string[]) =>
  paths.slice(0, SHOWN_PATHS).join(", ") + (paths.length > SHOWN_PATHS ? ` and ${paths.length - SHOWN_PATHS} more` : "");

/**
 * One line naming `paths` (ten at most), what becomes of them and the two ways
 * on, both the person's call: list them in the Unit's worktree's registry
 * (it lands with the Unit), or put the files back as `landsFrom` has them. At
 * the check `landsFrom` is the commit the Unit started from: a change there that
 * is not committed would not land, and a committed one would land unreviewed,
 * so putting it back is committed too. At a landing it is the Source Commit,
 * which finalize made with every one of those files as the Unit started with
 * them. Past ten files the commands name their folders, where nothing else
 * there would move.
 */
export function droppedTrackedPathsMessage(
  worktree: string,
  paths: readonly string[],
  landsFrom: string,
  rerun: string,
  atLanding = false,
): string {
  const one = paths.length === 1;
  const dropped = new Set(paths);
  const folders = [...new Set(paths.map((path) => {
    const parts = path.split("/");
    const at = parts.findIndex((part, index) =>
      index < parts.length - 1 && (SOURCE_FINGERPRINT_CONDITIONAL_NAMES as readonly string[]).includes(part));
    return at === -1 ? path : parts.slice(0, at + 1).join("/");
  }))].sort();
  const git = (args: string[]) =>
    spawnSync("git", ["-C", worktree, ...args, "--", ...folders], { encoding: "utf-8", maxBuffer: GIT_BUFFER, timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  const listed = (run: ReturnType<typeof git>): Set<string> | null =>
    run.status === 0 ? new Set(run.stdout.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, ""))) : null;
  const tree = git(["ls-tree", "-r", "-z", landsFrom]);
  const had = tree.status === 0
    ? new Set(tree.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1)))
    : new Set(paths);
  const gitlinks = new Set(tree.status === 0
    ? tree.stdout.split("\0").filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1))
    : []);
  const committed = atLanding || landsFrom === "HEAD"
    ? new Set<string>()
    : listed(git(["diff", "--name-only", "-z", "--no-renames", landsFrom, "HEAD"])) ?? new Set<string>();
  const anyCommitted = paths.some((path) => committed.has(path));
  const untracked = listed(git(["ls-files", "-z", "--others", "--exclude-standard"])) ?? new Set<string>();
  // git restore and git rm leave a skip-worktree entry alone, so its bit goes first.
  const skipped = new Set((git(["ls-files", "-v", "-z"]).stdout ?? "").split("\0")
    .filter((entry) => /^[Ss] /.test(entry)).map((entry) => entry.slice(2)));
  // An untracked file HEAD still holds was committed new and taken out of Git
  // since: leaving it out is still a commit, not a manifest edit.
  const unlisted = paths.filter((path) => !had.has(path) && untracked.has(path) && !committed.has(path));
  const back = paths.filter((path) => had.has(path));
  const fresh = paths.filter((path) => !had.has(path) && (!untracked.has(path) || committed.has(path)));
  const source = atLanding || back.some((path) => committed.has(path)) ? ` --source=${landsFrom}` : "";
  const argv = (files: readonly string[]): string | null => {
    const args = files.map(quoted);
    return args.some((arg) => arg === null) ? null : args.join(" ");
  };
  // A folder names what else moved there too: it stands in for the files only
  // where everything in it that differs from `landsFrom` is one of them.
  const moved = [
    ...(listed(git(["diff", "--name-only", "-z", "--no-renames", landsFrom])) ?? [""]),
    ...(listed(git(["diff", "--cached", "--name-only", "-z", "--no-renames", landsFrom])) ?? [""]),
    ...committed,
  ];
  const byFolder = back.length + fresh.length > SHOWN_PATHS && moved.every((path) => dropped.has(path));
  const folderArgs = byFolder ? argv(folders) : null;
  let commands: string[] | null;
  if (folderArgs !== null) {
    const restored = folders.filter((folder) => [...had].some((path) => path.startsWith(`${folder}/`)));
    const modules = back.filter((path) => gitlinks.has(path));
    commands = [
      ...(paths.some((path) => skipped.has(path)) ? [`git ls-files -- ${folderArgs} | git update-index --no-skip-worktree --stdin`] : []),
      `git rm -r -q --cached --ignore-unmatch -- ${folderArgs}`,
      ...(restored.length > 0 ? [`git restore --source=${landsFrom} --staged --worktree -- ${argv(restored)}`] : []),
      ...(modules.length > 0 ? [`git submodule update --init -- ${argv(modules)}`] : []),
    ];
  } else {
    const backArgs = argv(back);
    const freshArgs = argv(fresh);
    const modules = back.filter((path) => gitlinks.has(path));
    const unskip = [...back, ...fresh].filter((path) => skipped.has(path));
    commands = backArgs === null || freshArgs === null ? null : [
      ...(unskip.length > 0 ? [`git update-index --no-skip-worktree -- ${argv(unskip)}`] : []),
      ...(back.length > 0 ? [`git restore${source} --staged --worktree -- ${backArgs}`] : []),
      ...(modules.length > 0 ? [`git submodule update --init -- ${argv(modules)}`] : []),
      ...(fresh.length > 0 ? [`git rm -q --cached --ignore-unmatch -- ${freshArgs}`] : []),
    ];
  }
  const prose = [
    back.length > 0 ? "put back the files the Unit started with" : "",
    fresh.length > 0 ? "take the new ones out of Git (git rm --cached keeps them on disk)" : "",
  ].filter(Boolean).join(" and ");
  const runs = back.length + fresh.length === 0 ? ""
    : (commands === null ? prose : `run ${commands.join(" and ")} there`) + (anyCommitted ? ", then commit that" : "");
  const unclaim = unlisted.length === 0 ? "" : `take ${shownPaths(unlisted)} off the Unit's source manifest`;
  const leaveOut = [runs, unclaim].filter(Boolean).join(", and ");
  const fate = paths.every((path) => committed.has(path)) ? "would land without review"
    : anyCommitted ? "would not land, or where committed would land without review" : "would not land";
  // A file names no more than the change; a folder takes in the build output
  // beside it, which would then have to land as code too.
  const keep = paths.length <= SHOWN_PATHS ? paths : folders;
  const keepWhat = paths.length <= SHOWN_PATHS
    ? `${one ? "the file" : "the files"} to`
    : `the folder${folders.length === 1 ? "" : "s"} to`;
  const listKeep = paths.length <= SHOWN_PATHS
    ? "so list it in the Unit's source manifest"
    : `so list it, and every file under ${folders.length === 1 ? "that folder" : "those folders"}, in the Unit's source manifest`;
  const ways =
    `To keep ${one ? "the change" : "the changes"}, add ${keepWhat} ${SOURCE_FINGERPRINT_REGISTRY} at the root of the ` +
    `Unit's worktree ${worktree}, with any entries already there, for example {"version":1,"paths":${JSON.stringify(keep)}}; ` +
    `it lands with the Unit, ${listKeep}, then run ${rerun}. To leave ${one ? "it" : "them"} out, ${leaveOut}. `;
  return (
    `changes to ${unlisted.length === 0 ? "tracked " : ""}file${one ? "" : "s"} ${shownPaths(paths)} ${fate}: AI-DLC leaves folders named ` +
    `${SOURCE_FINGERPRINT_CONDITIONAL_NAMES.join(", ")} out of the code it reviews and lands, as build output. ` +
    `${theirCallLine(`${one ? "it is" : "they are"} the project's code`, `name ${one ? "the file" : "the files"}`)} ` +
    // A run nobody attends takes neither way on: both are the person's call.
    (humanTurnMintAllowed() ? ways : "") + "The worktree is kept"
  );
}
