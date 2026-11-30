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
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import {
  type AuditShardEvent,
  type WorkspaceSourceListing,
  type WorkspaceSourceState,
  aidlcOwnedSourceKey,
  baselineSourceSnapshotMissing,
  committedTextBytes,
  currentSwarmSourceMergeChain,
  currentSwarmSourceOpeningFingerprint,
  entrySkillInvocation,
  findStageBySlug,
  isLinkTargetListingKey,
  readAuditShardEvents,
  readBaselineSourceSnapshot,
  recordedSourceListingForCompare,
  recordedSourceListingUnderCurrentBoundary,
  repoDir,
  resolveGuardPolicy,
  sourceChangedOutsideAidlc,
  sourceKeysChangedOutsideAidlcSince,
  sourceListingChangedKeys,
  sourcePathIsRegistered,
  splitSourcePathKey,
  unitPlainName,
  withRepoBaselineAdditions,
  writeBaselineSourceSnapshot,
} from "./aidlc-lib.ts";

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
// cannot run, then the ways on from there. The landing names no restart over
// a damaged snapshot; only the landing offers to go ahead without the check
// (completion's message reaches the person as it is, with no step for the
// agent), and under the team's lock that offer gives way to where they set it.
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
  const restart = !merge || !taken
    ? `You can restart ${stage.name} (${entrySkillInvocation()} --stage ${stage.slug}) so I ${taken ? "take a new one" : "can take one"}`
    : null;
  const goAhead = merge && options.lock === null;
  const ways = restart === null
    ? goAhead ? "Tell me to go ahead without the check for this piece of work and I'll merge it." : ""
    : goAhead ? `${restart}, or tell me to go ahead without the check for this piece of work.` : `${restart}.`;
  const lock = options.lock === null
    ? ""
    : `Your team set this in ${options.lock.file}; once they change it there, tell me and I'll go ahead without the check.`;
  return [why, ways, lock].filter(Boolean).join(" ");
}

// Whether the person's source is as the build last verified it (the last
// landing's listing, else the stage's opening listing): the comparison a landing
// makes. False when no listing reads back or the evidence cannot be read; the
// caller then keeps its fingerprint compare.
export function swarmSourceUnchangedInStage(
  projectDir: string,
  slug: string,
  current: WorkspaceSourceState,
): boolean {
  try {
    const chain = currentSwarmSourceMergeChain(projectDir, slug);
    if (chain.state === "ready") return swarmSourceChangedSince(projectDir, slug, chain, current)?.length === 0;
    if (chain.state !== "none") return false;
    const opening = currentSwarmSourceOpeningFingerprint(projectDir, slug);
    return opening.state === "ready" && opening.listing !== undefined && swarmSourceChanged(
      projectDir,
      recordedSourceListingUnderCurrentBoundary(opening.listing, current.listing),
      current.listing,
    ).length === 0;
  } catch {
    return false;
  }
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
