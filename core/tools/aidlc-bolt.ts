// aidlc-bolt.ts — Construction-phase bolt lifecycle
//
// A bolt is one execution of stages 3.1-3.6 for a Unit (or small group of
// dependency-linked Units). This tool owns BOLT_STARTED, BOLT_COMPLETED,
// BOLT_FAILED, and AUTONOMY_MODE_SET emissions — separated from aidlc-state
// to keep Construction-phase specifics out of the general state tool.
// `abort` reuses BOLT_FAILED with a `Reason: aborted` field rather than
// adding a new event type — keeps the audit count stable and uses field
// taxonomy for sub-classification per the project pattern.
//
// AUTONOMY_MODE_SET also updates the Construction Autonomy Mode field in
// aidlc-state.md atomically with its audit emission.
//
// Per-Bolt worktree lifecycle integration. The CLI surface mirrors the
// lifecycle's three terminal states:
//   start --worktree  — fork state + audit + runtime-graph fragment on
//                       Bolt start (delegates to state-fork + audit-fork +
//                       fragment-fork; no duplicate writes)
//   complete --merge  — merge state + audit + runtime-graph fragment
//                       back to main on success
//   abort  --discard  — explicit user-driven abort; optional discard tear-down
// The fail subcommand means code-gen returned an error;
// halt-and-ask preserves the worktree by default. abort is the user's
// explicit "I want this gone" verb.
//
// Runtime-graph fragment-fork / fragment-merge complete the fork/merge
// triad alongside state and audit. The fragment file lives at the path
// worktreeRuntimeGraphPath resolves (gitignored, mirrors main). No new
// audit events for the fragment lifecycle — it rides on the existing
// STATE_FORKED + AUDIT_FORKED (fork) and STATE_MERGED + AUDIT_MERGED
// (merge) boundaries.
//
// Atomicity per the practices-promote / handleSetAutonomy precedent:
// validate inputs FIRST, emit primary audit event AFTER validation passes,
// THEN delegate to state-fork / audit-fork subprocess CLIs (which emit
// their own events inside withAuditLock). Never duplicate state mutations
// the sibling primitives already own (Bolt Refs, Worktree Path) — this is
// the t48 emitter-pairing rule.

import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { LONG_SUBPROCESS_TIMEOUT_MS, EXTENDED_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAuditEntry, appendAuditEntryUnlocked } from "./aidlc-audit.ts";
import { proveMessage, requestMessageStep } from "./aidlc-message-store.ts";
import { AUTONOMY_CHOICE_TYPE, openSlotQuestionId, QUESTION_ID_FIELD, QUESTION_TYPE_FIELD } from "./aidlc-questions.ts";
import {
  asksForHelp,
  boltAbortedFields,
  boltSlugForUnit,
  BOLT_INTENT_ID8_REGEX,
  emitError,
  errorMessage,
  claimAttemptFields,
  findStageBySlug,
  getField,
  holdsAuditLock,
  humanPresenceGuardDisabled,
  keepActiveDirectiveOverAutonomyWrite,
  readAuditShardEvents,
  recordHookDrop,
  unattendedHumanPresenceHint,
  auditBlockField,
  isTeamUnitOwnership,
  isWalkingSkeletonUnitOnMain,
  parseParkedStampInstant,
  relativeRecordDir,
  readStateFile,
  resolveAuditWorktreePath,
  requireLiveClaimForTeamUnit,
  resolveBoltDag,
  resolveBoltIdentity,
  resolveProjectDir,
  resolveWorkflowSelection,
  setOrInsertField,
  validateUnitName,
  slugify,
  validateLiveUnitScope,
  withAuditLock,
  worktreeStateFilePath,
  writeStateFile,
  verificationCommandRecovery,
  type BoltIdentity,
  legacyParkedRefPrefix,
  printUsageAndExit,
  resolveInvokingSessionId,
} from "./aidlc-lib.js";
import { isReadOnlyEngineProbe } from "./aidlc-locks.ts";
import {
  chatTookStepHere, isOpenPointsLine, joinReplyLine, pendingPersonLines, showReplyLinesWithThisCall,
} from "./aidlc-record-core.ts";
import { aidlcDispatcherInvocation, bunLaunchFlags, compiledExecutable, entrySkillInvocation } from "./aidlc-runtime-paths.ts";
import { type EngineInvocation, renderEngineInvocation } from "./aidlc-guard-operation.ts";
import {
  askConstructionCheckpoint,
  approveConstructionCheckpoint,
  rejectConstructionCheckpoint,
  resolveConstructionCheckpoint,
  verifyConstructionCheckpoint,
  type ApprovalFindingDispositions,
  type ConstructionCheckpointKind,
  type RejectedFindingDispositions,
} from "./aidlc-construction-checkpoints.ts";
import {
  approvalDispositionField, isLeftOpenLine, leaveNamedPointsToQuestion, rejectedFindingDispositionField,
  REVIEW_FINDING_DISPOSITIONS_FIELD, unitLineGoesInBox, unitQuestionLine,
} from "./aidlc-review-brief.ts";
import {
  askSwarmCheckpoint,
  approveSwarmCheckpoint,
  rejectSwarmCheckpoint,
  resolveSwarmCheckpoint,
} from "./aidlc-swarm-checkpoints.ts";

function resolveTeamUnitSlug(
  projectDir: string,
  name: string,
  explicitSlug?: string,
): string {
  const dag = resolveBoltDag(projectDir);
  if (dag.state !== "ok") {
    error("Team-owned Bolt starts require a valid authoritative Unit DAG.");
  }
  if (explicitSlug) {
    if (!dag.units.includes(explicitSlug)) {
      error(`Unit slug "${explicitSlug}" is not in the authoritative Unit DAG.`);
    }
    return explicitSlug;
  }
  const normalized = slugify(name);
  const matches = dag.units.filter(
    (unit) => unit === name || unit === normalized || slugify(unit) === normalized,
  );
  if (matches.length !== 1) {
    error(
      `Cannot resolve Bolt name "${name}" to exactly one authoritative Unit slug; pass --slug <unit>.`,
    );
  }
  return matches[0];
}

function emitAudit(
  pd: string,
  eventType: string,
  fields: Record<string, string>,
  intent?: string,
  space?: string
): void {
  if (holdsAuditLock(pd, intent, space)) {
    appendAuditEntryUnlocked(eventType, fields, pd, intent, space);
  } else {
    appendAuditEntry(eventType, fields, pd, intent, space);
  }
}

// The intent/space/repo SELECTOR re-serialised for a delegated sibling spawn. A
// Bolt pair (start --worktree / complete --merge) must propagate the SAME selector
// to every fork/merge primitive so they all target ONE intent end-to-end (vision
// §5). The --repo dimension (P7) likewise rides along so a delegated git op
// (aidlc-worktree discard on abort --discard) anchors to the same sibling repo the
// fork used. Returns [] when no flag is present -> the primitives default-resolve
// (the active cursor / inferred lone repo), today's behaviour.
function selectorArgs(flags: Record<string, string>): string[] {
  const out: string[] = [];
  if (flags.intent) out.push("--intent", flags.intent);
  if (flags.space) out.push("--space", flags.space);
  if (flags.repo) out.push("--repo", flags.repo);
  return out;
}

// --- Flag parsing ---

// Boolean flags carry no value. Filter them out before parseFlags so the
// strict value-required scan doesn't reject them. The --worktree / --merge
// / --discard flags drive the per-Bolt lifecycle integration.
const BOOLEAN_FLAGS = new Set(["--worktree", "--merge", "--discard"]);

function splitBooleanFlags(args: string[]): { booleans: Set<string>; rest: string[] } {
  const booleans = new Set<string>();
  const rest: string[] = [];
  for (const a of args) {
    if (BOOLEAN_FLAGS.has(a)) {
      booleans.add(a.slice(2));
    } else {
      rest.push(a);
    }
  }
  return { booleans, rest };
}

// Spawn a sibling tool (same project-dir) and return {ok, stdout, stderr}.
// Used by --worktree / --merge / --discard branches to delegate to
// state-fork / audit-fork / worktree-discard subcommands. Compound operations
// use the shared long backstop; discard also snapshots the source tree.
// On timeout, signal === "SIGTERM" distinguishes it from an exit-code failure.
function spawnSibling(
  pd: string,
  toolName:
    | "aidlc-state.ts"
    | "aidlc-audit.ts"
    | "aidlc-worktree.ts"
    | "aidlc-runtime.ts",
  subargs: string[]
): { ok: boolean; stdout: string; stderr: string; signal: string | null; status: number | null } {
  const executable = compiledExecutable();
  let command: string[];
  if (executable) {
    const noun = toolName.replace(/^aidlc-/, "").replace(/\.ts$/, "");
    if (noun === "audit") {
      const [verb, ...rest] = subargs;
      const publicVerb = verb === "audit-fork"
        ? "fork"
        : verb === "audit-merge" ? "merge" : verb;
      command = [executable, "engine", "audit", publicVerb, ...rest, "--project-dir", pd];
    } else {
      command = [executable, "engine", noun, ...subargs, "--project-dir", pd];
    }
  } else {
    command = [
      process.execPath,
      ...bunLaunchFlags(), fileURLToPath(new URL(`./${toolName}`, import.meta.url)),
      "--project-dir",
      pd,
      ...subargs,
    ];
  }
  const result = spawnSync(command[0], command.slice(1), {
    encoding: "utf-8",
    cwd: pd,
    timeout: toolName === "aidlc-worktree.ts" && subargs[0] === "discard"
      ? EXTENDED_SUBPROCESS_TIMEOUT_MS
      : LONG_SUBPROCESS_TIMEOUT_MS,
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    signal: result.signal,
    status: result.status,
  };
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) continue;
    if (i + 1 >= args.length) {
      error(`${a} expects a value, got end of arguments.`);
    }
    const val = args[i + 1];
    if (val.startsWith("--")) {
      error(`${a} expects a value, got another flag: "${val}". Did you forget the value?`);
    }
    flags[a.slice(2)] = val;
    i++;
  }
  return flags;
}

// Every value of a flag given once per item, in order; parseFlags, which runs
// first and checks each flag has a value, keeps only the last.
function flagValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) continue;
    if (args[i] === `--${name}`) values.push(args[i + 1]);
    i++;
  }
  return values;
}

function latestWorktreeCreationFields(
  projectDir: string,
  slug: string,
  identity: BoltIdentity,
): { modern: boolean; baseCommit: string | null; baseSourceListing: string | null } | null {
  const currentWorktreePath = identity.dir;
  const rows = readAuditShardEvents(projectDir)
    .filter(
      (row) =>
        row.event === "WORKTREE_CREATED" &&
        auditBlockField(row.block, "Bolt slug") === slug &&
        (
          auditBlockField(row.block, "Worktree path") !== null &&
          resolveAuditWorktreePath(
            projectDir,
            auditBlockField(row.block, "Worktree path") as string,
          ) === currentWorktreePath
        ),
    )
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      if (a.shard === b.shard) return a.pos - b.pos;
      return a.shard < b.shard ? -1 : 1;
    });
  if (rows.length === 0) return null;
  const latest = rows[rows.length - 1].block;
  const baseCommit = auditBlockField(latest, "Base commit");
  const baseSourceListing = auditBlockField(latest, "Base Source Listing");
  return {
    modern: baseCommit !== null || baseSourceListing !== null,
    baseCommit,
    baseSourceListing,
  };
}

function worktreeBaseFields(
  projectDir: string,
  slug: string,
  identity: BoltIdentity,
): { baseCommit: string; baseSourceListing: string } | null {
  const creation = latestWorktreeCreationFields(projectDir, slug, identity);
  const metaPath = join(identity.dir, ".aidlc", "worktree-meta.json");
  if (!existsSync(metaPath)) {
    if (creation?.modern) {
      throw new Error(`modern WORKTREE_CREATED for "${slug}" requires worktree metadata at ${metaPath}`);
    }
    return null;
  }

  let value: unknown;
  try {
    value = JSON.parse(readFileSync(metaPath, "utf-8")) as unknown;
  } catch (e) {
    throw new Error(`invalid worktree metadata at ${metaPath}: ${errorMessage(e)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`invalid worktree metadata at ${metaPath}: expected an object`);
  }
  const meta = value as Record<string, unknown>;
  const allowed = new Set([
    "version",
    "boltSlug",
    "intentId8",
    "branch",
    "baseBranch",
    "baseCommit",
    "baseSourceListing",
    "intentRecord",
    "repoSelector",
    "gitCommonDir",
    "gitCommonDirHash",
    "swarmUnit",
    "swarmBatch",
    "swarmStage",
    "swarmFloor",
  ]);
  const unknown = Object.keys(meta).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `invalid worktree metadata at ${metaPath}: unknown field(s): ${unknown.sort().join(", ")}`,
    );
  }
  if (meta.version !== 1) {
    throw new Error(`invalid worktree metadata at ${metaPath}: version must equal 1`);
  }
  if (meta.boltSlug !== slug) {
    throw new Error(
      `invalid worktree metadata at ${metaPath}: boltSlug must equal ${JSON.stringify(slug)}`,
    );
  }
  if (
    "intentId8" in meta &&
    (typeof meta.intentId8 !== "string" || !BOLT_INTENT_ID8_REGEX.test(meta.intentId8))
  ) {
    throw new Error(`invalid worktree metadata at ${metaPath}: intentId8 must be 8 lowercase hex characters when present`);
  }
  if ("branch" in meta && (typeof meta.branch !== "string" || meta.branch.length === 0)) {
    throw new Error(`invalid worktree metadata at ${metaPath}: branch must be non-empty when present`);
  }
  if (typeof meta.baseBranch !== "string" || meta.baseBranch.length === 0) {
    throw new Error(`invalid worktree metadata at ${metaPath}: baseBranch must be non-empty`);
  }
  if (typeof meta.baseCommit !== "string" || !/^[0-9a-f]{40,64}$/.test(meta.baseCommit)) {
    throw new Error(`invalid worktree metadata at ${metaPath}: baseCommit must be a Git object id`);
  }
  if (
    typeof meta.baseSourceListing !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(meta.baseSourceListing)
  ) {
    throw new Error(`invalid worktree metadata at ${metaPath}: baseSourceListing must be a sha256 fingerprint`);
  }
  if (
    creation?.modern &&
    (creation.baseCommit !== meta.baseCommit ||
      creation.baseSourceListing !== meta.baseSourceListing)
  ) {
    throw new Error(
      `worktree metadata at ${metaPath} does not match the authoritative WORKTREE_CREATED attestation`,
    );
  }
  if (
    "intentRecord" in meta &&
    (typeof meta.intentRecord !== "string" || meta.intentRecord.length === 0)
  ) {
    throw new Error(
      `invalid worktree metadata at ${metaPath}: intentRecord must be non-empty when present`,
    );
  }
  const swarmFields = [
    meta.swarmUnit,
    meta.swarmBatch,
    meta.swarmStage,
    meta.swarmFloor,
  ];
  const swarmCount = swarmFields.filter((value) => value !== undefined).length;
  if (swarmCount !== 0 && swarmCount !== swarmFields.length) {
    throw new Error(
      `invalid worktree metadata at ${metaPath}: swarmUnit/swarmBatch/swarmStage/swarmFloor must appear together`,
    );
  }
  if (
    swarmCount > 0 &&
    (typeof meta.swarmUnit !== "string" ||
      validateUnitName(meta.swarmUnit) !== null ||
      boltSlugForUnit(meta.swarmUnit) !== slug ||
      typeof meta.swarmBatch !== "string" ||
      !/^[1-9][0-9]*$/.test(meta.swarmBatch) ||
      typeof meta.swarmStage !== "string" ||
      meta.swarmStage.length === 0 ||
      typeof meta.swarmFloor !== "string" ||
      meta.swarmFloor.length === 0)
  ) {
    throw new Error(
      `invalid worktree metadata at ${metaPath}: swarm provenance is malformed`,
    );
  }
  if (creation !== null && !creation.modern) return null;
  return {
    baseCommit: meta.baseCommit,
    baseSourceListing: meta.baseSourceListing,
  };
}

// --- Subcommand: start ---
// Usage: aidlc-bolt start --name <bolt-names> --batch <n>
//                         [--walking-skeleton true|false]
//                         [--worktree --slug <kebab-slug>] [--repo <name>]
//                         [--intent <intent>] [--space <space>]
//
// --name accepts a single bolt name or comma-separated list for a parallel batch.
//
// --repo (P7): the sibling repo the Bolt operates in. start does no git itself
// (the worktree was created by aidlc-worktree create), but --repo rides the
// selector to every delegated primitive so the whole Bolt pair targets one repo.
//
// --worktree: after BOLT_STARTED, delegates to `aidlc-state.ts fork` and
// `aidlc-audit.ts audit-fork` to fork state and audit into the Bolt's
// worktree. Requires --slug for the kebab-case Bolt slug (per SKILL.md
// slug-derivation rule). Single-bolt only — csv batch with --worktree is
// rejected. Per-Bolt parallel batches issue N start --worktree calls, one
// per slug.
function handleStart(args: string[]): void {
  const { booleans, rest } = splitBooleanFlags(args);
  const flags = parseFlags(rest);
  if (!flags.name) error("Missing --name <bolt-name or csv>");
  if (!flags.batch) error("Missing --batch <batch-number>");
  if (!/^[1-9][0-9]*$/.test(flags.batch)) {
    error(`Invalid --batch: "${flags.batch}". Must be a positive integer.`);
  }

  const pd = resolveProjectDir(projectDir);
  const walkingSkeleton = flags["walking-skeleton"] === "true";
  const useWorktree = booleans.has("worktree");
  let stateContent: string | null = null;
  try {
    stateContent = readStateFile(pd);
  } catch (e) {
    if (useWorktree) {
      failJson("start-worktree", flags.slug, "state-read-failed", errorMessage(e));
    }
  }
  if (stateContent && getField(stateContent, "Status") === "Archived") {
    error(
      "Cannot start a Bolt for an Archived workflow. Bring it back first with " +
        `\`${entrySkillInvocation()} intent unarchive <name>\`.`,
    );
  }
  const teamOwnership = isTeamUnitOwnership(stateContent);
  const unitSlug = teamOwnership && !flags.name.includes(",")
    ? resolveTeamUnitSlug(pd, flags.name, flags.slug)
    : flags.slug ?? (!flags.name.includes(",") ? flags.name : undefined);

  if (useWorktree) {
    if (!flags.slug) {
      error("--worktree requires --slug <kebab-slug>");
    }
    if (flags.name.includes(",")) {
      error(
        `--worktree requires a single bolt name; got csv: "${flags.name}". Issue one start --worktree per bolt.`
      );
    }
  }
  if (teamOwnership) {
    if (!unitSlug) {
      error("Team-owned Bolt starts require one resolvable Unit slug.");
    }
    if (walkingSkeleton) {
      if (!isWalkingSkeletonUnitOnMain(pd, unitSlug)) {
        error(
          `Walking-skeleton bypass is valid only for the first DAG Unit on unscoped main; "${unitSlug}" does not qualify.`,
        );
      }
    } else {
      validateLiveUnitScope(pd, unitSlug);
    }
  }

  // Validate state and immutable worktree provenance before the audit emit.
  let baseFields: { baseCommit: string; baseSourceListing: string } | null = null;
  if (useWorktree) {
    try {
      const selection = resolveWorkflowSelection(pd, { intent: flags.intent, space: flags.space });
      const identity = resolveBoltIdentity(pd, flags.slug, selection);
      readStateFile(pd);
      baseFields = worktreeBaseFields(pd, flags.slug, identity);
    } catch (e) {
      failJson("start-worktree", flags.slug, "state-or-worktree-meta-read-failed", errorMessage(e));
    }
  }

  // Audit-first within validated context: emit BOLT_STARTED only after
  // shape checks pass. The state-fork / audit-fork primitives below emit
  // their own STATE_FORKED / AUDIT_FORKED rows inside withAuditLock — we
  // must not duplicate that here (per t48 emitter-pairing check).
  try {
    const fields: Record<string, string> = {
      "Bolt names": flags.name,
      "Batch number": flags.batch,
      "Walking skeleton": String(walkingSkeleton),
      ...claimAttemptFields(pd, unitSlug),
    };
    if (useWorktree) {
      fields["Bolt slug"] = unitSlug!;
      if (baseFields !== null) {
        fields["Base commit"] = baseFields.baseCommit;
        fields["Base Source Listing"] = baseFields.baseSourceListing;
      }
    } else if (teamOwnership) {
      fields["Bolt slug"] = unitSlug!;
    }
    emitAudit(pd, "BOLT_STARTED", fields, flags.intent, flags.space);
  } catch (e) {
    if (useWorktree) {
      failJson("start-worktree", flags.slug, "audit-emit-failed", errorMessage(e));
    }
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  if (!useWorktree) {
    console.log(
      JSON.stringify({
        emitted: "BOLT_STARTED",
        bolt_names: flags.name,
        batch: flags.batch,
        walking_skeleton: walkingSkeleton,
      })
    );
    return;
  }

  // --worktree path: delegate to state-fork (emits STATE_FORKED inside
  // withAuditLock; manages Bolt Refs append on main; writes worktree state
  // file). On failure, BOLT_STARTED is already in audit — emit BOLT_FAILED
  // recovery row so audit reflects the real outcome and doctor can
  // reconcile.
  const stateForkResult = spawnSibling(pd, "aidlc-state.ts", [
    "fork",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeleton ? ["--walking-skeleton-main"] : []),
  ]);
  if (!stateForkResult.ok) {
    const reason =
      stateForkResult.signal === "SIGTERM" ? "state-fork-timeout" : "state-fork-failed";
    failBolt(pd, flags.name, flags.slug, reason, stateForkResult.stderr || stateForkResult.stdout);
    failJson(
      "start-worktree",
      flags.slug,
      reason,
      `aidlc-state fork --slug ${flags.slug} exited ${stateForkResult.status}: ${stateForkResult.stderr || stateForkResult.stdout || "(no output)"}`
    );
  }

  // Audit-fork primitive. Emits AUDIT_FORKED audit-of-intent.
  const auditForkResult = spawnSibling(pd, "aidlc-audit.ts", [
    "audit-fork",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeleton ? ["--walking-skeleton-main"] : []),
  ]);
  if (!auditForkResult.ok) {
    const reason =
      auditForkResult.signal === "SIGTERM" ? "audit-fork-timeout" : "audit-fork-failed";
    failBolt(pd, flags.name, flags.slug, reason, auditForkResult.stderr || auditForkResult.stdout);
    failJson(
      "start-worktree",
      flags.slug,
      reason,
      `aidlc-audit audit-fork --slug ${flags.slug} exited ${auditForkResult.status}: ${auditForkResult.stderr || auditForkResult.stdout || "(no output)"}`
    );
  }

  // Fragment-fork primitive. Byte-copies main runtime-graph.json into
  // the worktree's fragment path; one-shot guard. No audit emit — the
  // fragment lifecycle rides on the existing STATE_FORKED + AUDIT_FORKED
  // boundary.
  const fragmentForkResult = spawnSibling(pd, "aidlc-runtime.ts", [
    "fragment-fork",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeleton ? ["--walking-skeleton-main"] : []),
  ]);
  if (!fragmentForkResult.ok) {
    const reason =
      fragmentForkResult.signal === "SIGTERM"
        ? "fragment-fork-timeout"
        : "fragment-fork-failed";
    failBolt(
      pd,
      flags.name,
      flags.slug,
      reason,
      fragmentForkResult.stderr || fragmentForkResult.stdout
    );
    failJson(
      "start-worktree",
      flags.slug,
      reason,
      `aidlc-runtime fragment-fork --slug ${flags.slug} exited ${fragmentForkResult.status}: ${fragmentForkResult.stderr || fragmentForkResult.stdout || "(no output)"}`
    );
  }

  console.log(
    JSON.stringify({
      emitted: "BOLT_STARTED",
      bolt_names: flags.name,
      batch: flags.batch,
      walking_skeleton: walkingSkeleton,
      slug: flags.slug,
      forked: ["STATE_FORKED", "AUDIT_FORKED", "RUNTIME_GRAPH_FORKED"],
    })
  );
}

// --- Subcommand: complete ---
// Usage: aidlc-bolt complete --name <bolt-names> --batch <n>
//                            [--merge --slug <kebab-slug>] [--repo <name>]
//                            [--intent <intent>] [--space <space>]
//
// --merge: after BOLT_COMPLETED, delegates to `aidlc-state.ts merge` and
// `aidlc-audit.ts audit-merge` to consolidate state + audit back to main.
// Single-bolt only -- csv batch with --merge is rejected.
function handleComplete(args: string[]): void {
  const { booleans, rest } = splitBooleanFlags(args);
  const flags = parseFlags(rest);
  if (!flags.name) error("Missing --name <bolt-name or csv>");
  if (!flags.batch) error("Missing --batch <batch-number>");
  if (!/^[1-9][0-9]*$/.test(flags.batch)) {
    error(`Invalid --batch: "${flags.batch}". Must be a positive integer.`);
  }

  const pd = resolveProjectDir(projectDir);
  const useMerge = booleans.has("merge");
  let stateContent: string | null = null;
  try {
    stateContent = readStateFile(pd);
  } catch {
    // Legacy non-worktree completion can emit against an audit-only fixture.
  }
  if (stateContent && getField(stateContent, "Status") === "Archived") {
    error(
      "Cannot complete a Bolt for an Archived workflow. Bring it back first with " +
        `\`${entrySkillInvocation()} intent unarchive <name>\`.`,
    );
  }
  const teamOwnership = isTeamUnitOwnership(stateContent);
  const unitSlug = teamOwnership && !flags.name.includes(",")
    ? resolveTeamUnitSlug(pd, flags.name, flags.slug)
    : flags.slug ?? (!flags.name.includes(",") ? flags.name : undefined);
  const walkingSkeletonMain =
    teamOwnership && !!unitSlug && isWalkingSkeletonUnitOnMain(pd, unitSlug);

  if (useMerge) {
    if (!flags.slug) {
      error("--merge requires --slug <kebab-slug>");
    }
    if (flags.name.includes(",")) {
      error(
        `--merge requires a single bolt name; got csv: "${flags.name}". Issue one complete --merge per bolt.`
      );
    }
    requireLiveClaimForTeamUnit(pd, unitSlug!, {
      intent: flags.intent,
      space: flags.space,
      walkingSkeletonMain: true,
    });
    // HOLD-MERGE invariant enforcement.
    // `hold-merge` sets `Merge-Held: true` on each successful Bolt's per-Bolt
    // forked state file while a failed sibling's halt-and-ask (AUQ) sequence is
    // open. This refusal pins that invariant in tooling so an orchestrator that
    // forgets the hold cannot land a merge mid-AUQ-sequence. Refusal is non-zero
    // exit + a JSON envelope on stdout; the orchestrator must call `aidlc-bolt
    // release-merge --slug <slug>` once the AUQ sequence resolves before retrying
    // complete --merge.
    if (isMergeHeld(pd, flags.slug, flags.intent, flags.space)) {
      failJson(
        "complete-merge",
        flags.slug,
        "merge-held",
        `Merge held by HOLD-MERGE invariant; resolve the failed-sibling halt-and-ask sequence and run \`${aidlcDispatcherInvocation("bolt release-merge")} --slug ${flags.slug}\` before retrying.`
      );
    }
  }

  try {
    const fields: Record<string, string> = {
      "Bolt names": flags.name,
      "Batch number": flags.batch,
    };
    if (useMerge) {
      fields["Bolt slug"] = flags.slug;
    }
    Object.assign(fields, claimAttemptFields(pd, unitSlug));
    emitAudit(pd, "BOLT_COMPLETED", fields, flags.intent, flags.space);
  } catch (e) {
    if (useMerge) {
      failJson("complete-merge", flags.slug, "audit-emit-failed", errorMessage(e));
    }
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  if (!useMerge) {
    console.log(
      JSON.stringify({ emitted: "BOLT_COMPLETED", bolt_names: flags.name, batch: flags.batch })
    );
    return;
  }

  // Delegate to state-merge (emits STATE_MERGED inside withAuditLock;
  // removes slug from main's Bolt Refs; merges per-field rules from worktree).
  const stateMergeResult = spawnSibling(pd, "aidlc-state.ts", [
    "merge",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeletonMain ? ["--walking-skeleton-main"] : []),
  ]);
  if (!stateMergeResult.ok) {
    const reason =
      stateMergeResult.signal === "SIGTERM" ? "state-merge-timeout" : "state-merge-failed";
    failBolt(pd, flags.name, flags.slug, reason, stateMergeResult.stderr || stateMergeResult.stdout);
    failJson(
      "complete-merge",
      flags.slug,
      reason,
      `aidlc-state merge --slug ${flags.slug} exited ${stateMergeResult.status}: ${stateMergeResult.stderr || stateMergeResult.stdout || "(no output)"}`
    );
  }

  // Audit-merge primitive. Emits AUDIT_MERGED after appending the
  // worktree's post-fork delta to main audit.
  const auditMergeResult = spawnSibling(pd, "aidlc-audit.ts", [
    "audit-merge",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeletonMain ? ["--walking-skeleton-main"] : []),
  ]);
  if (!auditMergeResult.ok) {
    const reason =
      auditMergeResult.signal === "SIGTERM" ? "audit-merge-timeout" : "audit-merge-failed";
    failBolt(pd, flags.name, flags.slug, reason, auditMergeResult.stderr || auditMergeResult.stdout);
    failJson(
      "complete-merge",
      flags.slug,
      reason,
      `aidlc-audit audit-merge --slug ${flags.slug} exited ${auditMergeResult.status}: ${auditMergeResult.stderr || auditMergeResult.stdout || "(no output)"}`
    );
  }

  // Fragment-merge primitive. Removes the worktree's runtime-graph.json
  // fragment. Idempotent — fragment-absent is a clean no-op. The post-Bash
  // hook fires after this Bash invocation returns, sees AUDIT_MERGED in the
  // last 3 audit blocks (per aidlc-rebuild-stage-graph.ts transitionRegex),
  // and rebuilds main runtime-graph with instances[] populated for this slug.
  const fragmentMergeResult = spawnSibling(pd, "aidlc-runtime.ts", [
    "fragment-merge",
    "--slug",
    flags.slug,
    ...selectorArgs(flags),
    ...(walkingSkeletonMain ? ["--walking-skeleton-main"] : []),
  ]);
  if (!fragmentMergeResult.ok) {
    const reason =
      fragmentMergeResult.signal === "SIGTERM"
        ? "fragment-merge-timeout"
        : "fragment-merge-failed";
    failBolt(
      pd,
      flags.name,
      flags.slug,
      reason,
      fragmentMergeResult.stderr || fragmentMergeResult.stdout
    );
    failJson(
      "complete-merge",
      flags.slug,
      reason,
      `aidlc-runtime fragment-merge --slug ${flags.slug} exited ${fragmentMergeResult.status}: ${fragmentMergeResult.stderr || fragmentMergeResult.stdout || "(no output)"}`
    );
  }

  console.log(
    JSON.stringify({
      emitted: "BOLT_COMPLETED",
      bolt_names: flags.name,
      batch: flags.batch,
      slug: flags.slug,
      merged: ["STATE_MERGED", "AUDIT_MERGED", "RUNTIME_GRAPH_MERGED"],
    })
  );
}

// --- Subcommand: fail ---
// Usage: aidlc-bolt fail --name <failed-bolt> --error <summary>
//                        [--slug <kebab-slug>] [--succeeded-siblings <csv>]
//
// `--slug` is optional but should be passed by halt-and-ask flows so
// downstream `aidlc-worktree info --slug` can correlate the failed Bolt
// with its WORKTREE_CREATED audit entry. `--name` is the human-prose Bolt
// name; `--slug` is the kebab-case derivative threaded through worktree
// commands.
function handleFail(args: string[]): void {
  const flags = parseFlags(args);
  if (!flags.name) error("Missing --name <failed-bolt>");
  if (!flags.error) error("Missing --error <summary>");

  const pd = resolveProjectDir(projectDir);
  const fields: Record<string, string> = {
    "Failed Bolt": flags.name,
    "Error summary": flags.error,
  };
  if (flags.slug) {
    fields["Bolt slug"] = flags.slug;
  }
  Object.assign(fields, claimAttemptFields(pd, flags.slug ?? flags.name));
  if (flags["succeeded-siblings"]) {
    fields["Succeeded siblings"] = flags["succeeded-siblings"];
  }

  try {
    emitAudit(pd, "BOLT_FAILED", fields);
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  console.log(
    JSON.stringify({ emitted: "BOLT_FAILED", failed_bolt: flags.name, error: flags.error })
  );
}

// --- Subcommand: abort ---
// Usage: aidlc-bolt abort --name <bolt-name> --slug <kebab-slug> --reason <text>
//                         [--discard] [--repo <name>]
//                         [--intent <intent>] [--space <space>]
//
// Explicit user-driven abort (Issue 75 US-1). Emits BOLT_FAILED with
// `Reason: aborted` for sub-classification — keeps the audit count stable
// vs adding a new BOLT_ABORTED event type. Distinct from `fail` (which is
// emitted by the orchestrator when code-gen returns failure).
//
// Default behaviour preserves the worktree directory for inspection. With
// --discard, calls aidlc-worktree discard --slug <slug> to park then remove it.
// WORKTREE_DISCARDED emits after parking and before removal; a parking failure
// halts before audit/removal, leaving the live attempt intact.
function handleAbort(args: string[]): void {
  const { booleans, rest } = splitBooleanFlags(args);
  const flags = parseFlags(rest);
  if (!flags.name) error("Missing --name <bolt-name>");
  if (!flags.slug) error("Missing --slug <kebab-slug>");
  if (!flags.reason) error("Missing --reason <text>");

  const pd = resolveProjectDir(projectDir);
  const selection = resolveWorkflowSelection(pd, { intent: flags.intent, space: flags.space });
  if (selection.intent !== null) flags.intent = selection.intent;
  flags.space = selection.space;
  const useDiscard = booleans.has("discard");
  let parkedRef: string | null = null;
  let parkedStamp: string | null = null;
  let parkedMode: "snapshot" | "branch-tip" | "evidence-only" | null = null;
  let parkedRepo: string | null = null;

  // Discard-FIRST when --discard set, audit-AFTER. If we emitted BOLT_FAILED
  // (Reason: aborted) before discard and discard then timed out / errored,
  // the audit would claim the Bolt was aborted-and-cleaned-up while the
  // worktree directory still existed on disk and the slug remained in main's
  // Bolt Refs (cleared by `aidlc-state.ts merge`). Default path (no --discard)
  // preserves the worktree per US-1 AC, so emit-before-noop is safe and the
  // ordering only matters for --discard.
  if (useDiscard) {
    const identity = resolveBoltIdentity(pd, flags.slug, selection);
    const result = spawnSibling(pd, "aidlc-worktree.ts", [
      "discard",
      "--slug",
      flags.slug,
      ...selectorArgs(flags),
    ]);
    if (!result.ok) {
      const reason = result.signal === "SIGTERM" ? "discard-timeout" : "discard-failed";
      failJson(
        "abort-discard",
        flags.slug,
        reason,
        `aidlc-worktree discard --slug ${flags.slug} exited ${result.status}: ${result.stderr || result.stdout || "(no output)"}`
      );
    }
    try {
      const discarded = JSON.parse(result.stdout);
      if (typeof discarded?.parked_ref === "string") parkedRef = discarded.parked_ref;
      if (typeof discarded?.parked_stamp === "string" &&
        (discarded.parked_mode === "snapshot" || discarded.parked_mode === "branch-tip" || discarded.parked_mode === "evidence-only") &&
        (discarded.parked_repo === null || typeof discarded.parked_repo === "string")) {
        parkedStamp = discarded.parked_stamp;
        parkedMode = discarded.parked_mode;
        parkedRepo = discarded.parked_repo;
      } else if (parkedRef !== null) {
        const namespace = parkedRef;
        const prefix = [identity.parkedRefPrefix, legacyParkedRefPrefix(flags.slug)]
          .find((candidate) => namespace.startsWith(candidate));
        const stamp = prefix === undefined ? "" : parkedRef.slice(prefix.length);
        if (parseParkedStampInstant(stamp) !== null) parkedStamp = stamp;
      }
    } catch {
      // Older sibling versions or no-op output may not carry a recovery descriptor.
    }
  }

  // Audit emission AFTER discard side-effect lands successfully (or no
  // side-effect requested). On audit emit failure here, the worktree is
  // already gone (if --discard) but the audit row is missing.
  try {
    emitAudit(pd, "BOLT_FAILED", boltAbortedFields(pd, flags.name, flags.slug, flags.reason), flags.intent, flags.space);
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  let restoreOperation: EngineInvocation | undefined;
  let restoreHint: string | undefined;
  let restoreHintError: string | undefined;
  let recoveryHint: string | undefined;
  if (parkedRef !== null && (parkedMode === "snapshot" || parkedMode === "branch-tip")) {
    restoreOperation = {
      route: "worktree",
      args: [
        "restore", "--slug", flags.slug,
        ...(parkedStamp === null ? [] : ["--parked", parkedStamp]),
        "--repo", parkedRepo ?? ".",
        ...selectorArgs(flags),
      ],
    };
    try {
      restoreHint = renderEngineInvocation(restoreOperation);
    } catch (e) {
      restoreHintError = errorMessage(e);
    }
  } else if (parkedRef !== null && parkedMode === null) {
    // Legacy output identifies a namespace, not its repository or saved mode.
    // Doctor can inspect the parked refs without guessing a restore target.
    recoveryHint = "run doctor to list set-aside attempts and their exact restore commands";
  }

  console.log(
    JSON.stringify({
      emitted: "BOLT_FAILED",
      reason: "aborted",
      abort_reason: flags.reason,
      failed_bolt: flags.name,
      slug: flags.slug,
      discarded: useDiscard,
      parked_ref: parkedRef,
      ...(parkedRef !== null ? {
        parked_stamp: parkedStamp,
        parked_mode: parkedMode,
        parked_repo: parkedRepo,
      } : {}),
      ...(recoveryHint === undefined ? {} : { recovery_hint: recoveryHint }),
      ...(restoreOperation === undefined ? {} : {
        restore_operation: restoreOperation,
        restore_hint: restoreHint,
        restore_hint_error: restoreHintError,
        parked_excludes: parkedMode === "branch-tip"
          ? ["uncommitted files (no working tree existed)"]
          : ["ignored files", "eol/text=auto normalization"],
      }),
    })
  );
}

// --- Subcommand: hold-merge / release-merge ---
// Usage: aidlc-bolt hold-merge --slug <slug>
//        aidlc-bolt release-merge --slug <slug>
//        (both also take [--intent <intent>] [--space <space>])
//
// HOLD-MERGE invariant tooling. Sets / clears the `Merge-Held` field in
// the per-Bolt forked state file in the selected intent's worktree record.
// Idempotent — re-running hold-merge on an already-held Bolt or
// release-merge on an unheld Bolt succeeds without error. The field is
// inserted under `## Project Information` on first hold-merge so the
// current state template does not need a bump for this optional marker.
// Reads are via `isMergeHeld` below; checked in `complete --merge` to
// refuse mid-AUQ merges and exposed via `aidlc-worktree info` for
// resume-path checks.
//
// No audit emission — Merge-Held is internal coordination state, not a
// user-visible event. The audit row that matters for doctor is the
// BOLT_FAILED that opens the multi-failure sequence and the BOLT_COMPLETED
// that closes each survivor's merge once the hold lifts.
function handleHoldMerge(args: string[]): void {
  const flags = parseFlags(args);
  if (!flags.slug) error("Missing --slug <kebab-slug>");
  const pd = resolveProjectDir(projectDir);
  setMergeHeld(pd, flags.slug, true, flags.intent, flags.space);
  console.log(JSON.stringify({ slug: flags.slug, merge_held: true }));
}

function handleReleaseMerge(args: string[]): void {
  const flags = parseFlags(args);
  if (!flags.slug) error("Missing --slug <kebab-slug>");
  const pd = resolveProjectDir(projectDir);
  setMergeHeld(pd, flags.slug, false, flags.intent, flags.space);
  console.log(JSON.stringify({ slug: flags.slug, merge_held: false }));
}

// Resolve the per-Bolt forked state file path for `slug`. Returns null when
// the worktree directory or state file is absent (a missing forked state
// file is treated as "not held" — the caller proceeds without refusal).
function forkedState(
  pd: string,
  slug: string,
  intent?: string,
  space?: string,
): { worktree: string; statePath: string } | null {
  const selection = resolveWorkflowSelection(pd, { intent, space });
  const identity = resolveBoltIdentity(pd, slug, selection);
  const wtPath = identity.dir;
  // Pin the worktree mirror to the SAME record the state fork wrote (null ->
  // bare space record prefix).
  const recordPrefix = relativeRecordDir(pd, intent, space);
  const wtStatePath = worktreeStateFilePath(wtPath, recordPrefix);
  if (!existsSync(wtStatePath)) return null;
  return { worktree: wtPath, statePath: wtStatePath };
}

function forkedStateFilePath(pd: string, slug: string, intent?: string, space?: string): string | null {
  return forkedState(pd, slug, intent, space)?.statePath ?? null;
}

function isMergeHeld(pd: string, slug: string, intent?: string, space?: string): boolean {
  const path = forkedStateFilePath(pd, slug, intent, space);
  if (!path) return false;
  const content = readFileSync(path, "utf-8");
  const value = getField(content, "Merge-Held");
  return value === "true";
}

function setMergeHeld(pd: string, slug: string, held: boolean, intent?: string, space?: string): void {
  const forked = forkedState(pd, slug, intent, space);
  if (!forked) {
    error(
      `No per-Bolt forked state file for slug "${slug}" - was \`${aidlcDispatcherInvocation("bolt start")} --worktree --slug ${slug}\` run?`
    );
  }
  const content = readFileSync(forked.statePath, "utf-8");
  const value = held ? "true" : "false";
  // Nothing to change (a release on a Bolt that was never held): the forked
  // state and the worker's issued step stay exactly as they are.
  if ((getField(content, "Merge-Held") ?? "false") === value) return;
  const updated = setOrInsertField(content, "## Project Information", "Merge-Held", value);
  writeFileSync(forked.statePath, updated, "utf-8");
  // The hold is coordination state, not a new step: the worker's issued
  // directive stays current, so its approval checks keep passing after finalize.
  try {
    keepActiveDirectiveOverAutonomyWrite(forked.worktree, content, updated);
  } catch (e) {
    recordHookDrop(forked.worktree, "active-directive", errorMessage(e));
  }
}

// --- Subcommand: dispatch-event ---
// Usage: aidlc-bolt dispatch-event --event MERGE_DISPATCH_INVOKED --slug <slug>
//                                  [--pinned-oid <40-hex>
//                                   --attempt-generation <positive-int>
//                                   --pin-id <uuid>]
//                                  --practices-excerpt <text>
//        aidlc-bolt dispatch-event --event MERGE_DISPATCH_RETURNED --slug <slug>
//                                  [--pinned-oid <40-hex>
//                                   --attempt-generation <positive-int>
//                                   --pin-id <uuid>]
//                                  --strategy <squash|merge|rebase>
//                                  --target <branch> --confidence <0-1>
//                                  --notes <text>
//        aidlc-bolt dispatch-event --event MERGE_DISPATCH_FALLBACK --slug <slug>
//                                  [--pinned-oid <40-hex>
//                                   --attempt-generation <positive-int>
//                                   --pin-id <uuid>]
//                                  --reason <enum> --defaults <text>
//
// Wires the three MERGE_DISPATCH_* events by emitting via `emitAudit` per
// event variant. The conductor brackets each aidlc-pipeline-deploy-agent
// merge-strategy dispatch: pre-call INVOKED, post-call RETURNED on successful
// parse, FALLBACK on timeout/malformed-YAML. A pinned Unit's merge gate reads
// none of them: its strategy and target are the pin's (aidlc-unit.ts
// pinnedMergeGate).
//
// Emit-only contract: no state mutation, no spawn. Pure audit emission so
// doctor can reconcile orphan INVOKED rows (slug + timestamp window).
//
// t48 emitter-pairing requires a literal event name in each case branch's
// emitAudit call -- Map indirection on the --event flag breaks the call-site
// scan in tests/integration/t48-audit-event-emitters.test.ts. Three cases,
// three literal emit calls; DISPATCH_EVENTS names the same three for the
// messages and usage.
const DISPATCH_EVENTS: readonly string[] = ["MERGE_DISPATCH_INVOKED", "MERGE_DISPATCH_RETURNED", "MERGE_DISPATCH_FALLBACK"];
const MERGE_STRATEGIES: readonly string[] = ["squash", "merge", "rebase"];

function handleDispatchEvent(args: string[]): void {
  const flags = parseFlags(args);
  if (!flags.event) error(`Missing --event <${DISPATCH_EVENTS.join("|")}>`);
  if (!flags.slug) error("Missing --slug <kebab-slug>");

  const pd = resolveProjectDir(projectDir);
  const pinnedOid = flags["pinned-oid"];
  const attemptGeneration = flags["attempt-generation"];
  const pinId = flags["pin-id"];
  if (
    (pinnedOid === undefined) !== (attemptGeneration === undefined) ||
    (pinnedOid === undefined) !== (pinId === undefined) ||
    (pinnedOid !== undefined && !/^[0-9a-f]{40}$/.test(pinnedOid)) ||
    (
      attemptGeneration !== undefined &&
      !/^[1-9][0-9]*$/.test(attemptGeneration)
    ) ||
    (pinId !== undefined && !/^[0-9a-f-]{36}$/.test(pinId))
  ) {
    error(
      "--pinned-oid <40-hex>, --attempt-generation <positive integer>, and --pin-id <uuid> must be supplied together.",
    );
  }
  const transactionFields: Record<string, string> = {};
  if (pinnedOid && attemptGeneration && pinId) {
    transactionFields["Pinned OID"] = pinnedOid;
    transactionFields["Attempt Generation"] = attemptGeneration;
    transactionFields["Pin Transaction"] = pinId;
  }

  // Per-variant flag validation + literal emit. Fields populate per the
  // MERGE_DISPATCH_* schema rows in audit-format.md.
  switch (flags.event) {
    case "MERGE_DISPATCH_INVOKED": {
      if (!flags["practices-excerpt"]) {
        error("MERGE_DISPATCH_INVOKED requires --practices-excerpt <text>");
      }
      const fields: Record<string, string> = {
        "Bolt slug": flags.slug,
        "Practices section excerpt": flags["practices-excerpt"],
        ...transactionFields,
      };
      try {
        emitAudit(pd, "MERGE_DISPATCH_INVOKED", fields);
      } catch (e) {
        error(`Audit emission failed: ${errorMessage(e)}`);
      }
      console.log(JSON.stringify({ emitted: "MERGE_DISPATCH_INVOKED", slug: flags.slug }));
      return;
    }
    case "MERGE_DISPATCH_RETURNED": {
      if (!flags.strategy) error(`MERGE_DISPATCH_RETURNED requires --strategy <${MERGE_STRATEGIES.join("|")}>`);
      if (!MERGE_STRATEGIES.includes(flags.strategy)) {
        error(`Invalid --strategy: ${flags.strategy}. Must be one of: ${MERGE_STRATEGIES.join(", ")}.`);
      }
      if (!flags.target) error("MERGE_DISPATCH_RETURNED requires --target <branch>");
      if (!flags.confidence) error("MERGE_DISPATCH_RETURNED requires --confidence <0-1>");
      const conf = parseFloat(flags.confidence);
      if (Number.isNaN(conf) || conf < 0 || conf > 1) {
        error(`Invalid --confidence: ${flags.confidence}. Must be a number in [0, 1].`);
      }
      if (!flags.notes) error("MERGE_DISPATCH_RETURNED requires --notes <text>");
      const fields: Record<string, string> = {
        "Bolt slug": flags.slug,
        Strategy: flags.strategy,
        "Target branch": flags.target,
        Confidence: flags.confidence,
        Notes: flags.notes,
        ...transactionFields,
      };
      try {
        emitAudit(pd, "MERGE_DISPATCH_RETURNED", fields);
      } catch (e) {
        error(`Audit emission failed: ${errorMessage(e)}`);
      }
      console.log(JSON.stringify({ emitted: "MERGE_DISPATCH_RETURNED", slug: flags.slug }));
      return;
    }
    case "MERGE_DISPATCH_FALLBACK": {
      if (!flags.reason) error("MERGE_DISPATCH_FALLBACK requires --reason <enum>");
      if (!flags.defaults) error("MERGE_DISPATCH_FALLBACK requires --defaults <text>");
      const fields: Record<string, string> = {
        "Bolt slug": flags.slug,
        "Fallback reason": flags.reason,
        "Defaults applied": flags.defaults,
        ...transactionFields,
      };
      try {
        emitAudit(pd, "MERGE_DISPATCH_FALLBACK", fields);
      } catch (e) {
        error(`Audit emission failed: ${errorMessage(e)}`);
      }
      console.log(JSON.stringify({ emitted: "MERGE_DISPATCH_FALLBACK", slug: flags.slug }));
      return;
    }
    default:
      error(
        `Invalid --event: ${flags.event}. Must be one of: ${DISPATCH_EVENTS.join(", ")}.`
      );
  }
}

// --- Subcommand: set-autonomy ---
const AUTONOMY_MODES: readonly string[] = ["autonomous", "gated"];

// Usage: aidlc-bolt set-autonomy --mode autonomous|gated
//
// Emits AUTONOMY_MODE_SET AND updates the Construction Autonomy Mode field
// in aidlc-state.md atomically (audit-first).
function handleSetAutonomy(args: string[]): void {
  const flags = parseFlags(args);
  if (!flags.mode) error(`Missing --mode <${AUTONOMY_MODES.join("|")}>`);
  if (!AUTONOMY_MODES.includes(flags.mode)) {
    error(`Invalid --mode: ${flags.mode}. Must be ${AUTONOMY_MODES.map((mode) => `'${mode}'`).join(" or ")}.`);
  }

  const pd = resolveProjectDir(projectDir);

  // One lock covers presence check -> audit consume -> state write. Otherwise
  // two grants, or a grant racing approval, can both observe one fresh turn.
  withAuditLock(pd, () => {
    const content = readStateFile(pd);
    if (getField(content, "Status") === "Archived") {
      error(
        "Cannot change autonomy for an Archived workflow. Bring it back first with " +
          `\`${entrySkillInvocation()} intent unarchive <name>\`.`,
      );
    }
    // Human-presence guard on ESCALATION only. Switching to autonomous is the
    // person's grant: the agent names the message they chose it in (--message),
    // proved, and the AUTONOMY_MODE_SET row uses it up. De-escalation restores
    // gates without presence. The approval given in the same message ("approve
    // the plan, and run on its own from here") leaves the rest of it standing,
    // as for the switches.
    let grantedBy: string | undefined;
    if (flags.mode === "autonomous" && !humanPresenceGuardDisabled()) {
      if (flags.message !== undefined) {
        const proof = proveMessage(pd, flags.message, "request", { request: true });
        if ("refusal" in proof) error(proof.refusal);
        grantedBy = proof.message.id;
      } else {
        error(
          "Refusing to switch Construction to autonomous: it waives every later gate, so it is granted only by the " +
            "person's answer to the ladder prompt, named with --message <id>. " +
            requestMessageStep(pd, "Run it with --message <id> after they choose it.") +
            ` Do not log the ladder choice via ${aidlcDispatcherInvocation("log answer")}; the choice is recorded by set-autonomy itself.` +
            unattendedHumanPresenceHint(pd),
        );
      }
    }

    // Validate state-file shape before the audit-first mutation.
    //
    // `Construction Autonomy Mode` is declared by the shipped state template
    // (knowledge/aidlc-shared/state-template.md, under `## Current Status`) but
    // the generator does not emit it, so a real state file usually lacks the
    // line. setFieldStrict throws "Field not found in state file" in that case,
    // which made the grant unrecordable and `autonomous` unreachable — see
    // issue #1045. setOrInsertField writes it where the template declares it,
    // healing both freshly generated and pre-existing state files without an
    // init-time shape change or a migration. The shape check survives:
    // appendUnderHeading throws when `## Current Status` is absent, so a
    // malformed state file still fails closed before the audit-first mutation.
    let updated: string;
    try {
      updated = setOrInsertField(
        content,
        "## Current Status",
        "Construction Autonomy Mode",
        flags.mode,
      );
    } catch (e) {
      error(`State update failed: ${errorMessage(e)}`);
    }

    // The answer to the engine's autonomy offer, when one is open, names it.
    const offer = openSlotQuestionId(pd, { type: AUTONOMY_CHOICE_TYPE });
    try {
      emitAudit(pd, "AUTONOMY_MODE_SET", {
        Mode: flags.mode,
        ...(grantedBy !== undefined ? { "Message Id": grantedBy } : {}),
        ...(offer !== null ? { [QUESTION_ID_FIELD]: offer, [QUESTION_TYPE_FIELD]: AUTONOMY_CHOICE_TYPE } : {}),
      });
    } catch (e) {
      error(`Audit emission failed: ${errorMessage(e)}`);
    }
    writeStateFile(pd, updated);
    // The step already issued stays the open step: the plan question is still
    // the person's to answer, and the build of a plan they approved goes on.
    try {
      keepActiveDirectiveOverAutonomyWrite(pd, content, updated);
    } catch (e) {
      recordHookDrop(pd, "active-directive", errorMessage(e));
    }
  });

  console.log(
    JSON.stringify({
      emitted: "AUTONOMY_MODE_SET",
      mode: flags.mode,
      state_updated: true,
    })
  );
}

// --- CLI entry point ---

// The session a checkpoint question and its answer belong to. The tool finds
// the session it runs in, the same way the engine does; `--session` is only an
// override, so an agent never has to look its own session up. When two
// sessions claim this process, the resolver's own refusal names the way out.
// The person's approval or rejection needs it as much as the ask does: with no
// session to find, the agent retries the same action with the one it asked
// in, and the reply the person already gave is never asked for again.
function checkpointSession(pd: string, flagged: string | undefined, required: boolean): string {
  const session = flagged?.trim() || resolveInvokingSessionId(pd) || "";
  if (required && !session) {
    error(
      "Could not tell which session this is. Run the command again with " +
        "--session set to the Runtime Session shown in this session's AI-DLC context.",
    );
  }
  return session;
}

// What checkpoint and swarm-checkpoint accept, for their messages and usage;
// each action is a case of its handler's switch.
const CHECKPOINT_KINDS: readonly ConstructionCheckpointKind[] = ["unit", "skeleton"];
const CHECKPOINT_ACTIONS: readonly string[] = ["status", "ask", "verify", "approve", "reject"];
const SWARM_CHECKPOINT_ACTIONS: readonly string[] = ["status", "ask", "approve", "reject"];
const FINDING_FLAGS_USAGE = "--fix-finding and --accept-finding <review-artifact>#R-NN (approve), --reject-finding and " +
  "--reopen-finding <review-artifact>#R-NN=<the person's reason> (approve or reject), once per finding";
const CHECKPOINT_FLAGS: readonly string[] = [
  "unit", "kind", "action", "session", "user-input", "reason", "message", "timeout-ms", "over-unfinished-review",
  "over-failed-check", "fix-finding", "accept-finding", "reject-finding", "reopen-finding",
];
const SWARM_CHECKPOINT_FLAGS: readonly string[] = [
  "batch", "units", "action", "session", "user-input", "reason", "message", "fix-finding", "accept-finding",
  "reject-finding", "reopen-finding",
];

// A flag a checkpoint does not take is refused before anything is recorded:
// dropped, a misspelled --fix-finding would record the finding as left open,
// and the corrected retry still takes the person's reply.
function refuseUnknownFlags(command: string, flags: Record<string, string>, accepted: readonly string[]): void {
  const unknown = Object.keys(flags).find((name) => !accepted.includes(name));
  if (unknown !== undefined) {
    error(`${command} does not accept "--${unknown}". It accepts ${accepted.map((name) => `--${name}`).join(", ")}.`);
  }
}

// A checkpoint's approval records the open review findings of the stages and
// Units it covers, through the review ledger's writer: what the person said of
// each one they named (the four finding flags), as at a stage's gate.
function checkpointFindingDispositions(pd: string, args: string[]): ApprovalFindingDispositions {
  const named = {
    fix: flagValues(args, "fix-finding"),
    accept: flagValues(args, "accept-finding"),
    reject: flagValues(args, "reject-finding"),
    reopen: flagValues(args, "reopen-finding"),
  };
  return (stages, units, decider): Record<string, string> => {
    const field = approvalDispositionField(
      pd, stages.flatMap((slug) => findStageBySlug(slug) ?? []), units, decider, named,
    );
    return field === undefined ? {} : { [REVIEW_FINDING_DISPOSITIONS_FIELD]: field };
  };
}

// A checkpoint's Request Changes records the findings the person rejected
// (--reject-finding) or said are not fixed (--reopen-finding), as at a stage's gate.
function checkpointRejectedFindings(pd: string, args: string[]): RejectedFindingDispositions {
  const rejected = flagValues(args, "reject-finding");
  const reopened = flagValues(args, "reopen-finding");
  return (stages, units): Record<string, string> => {
    const field = rejectedFindingDispositionField(
      pd, stages.flatMap((slug) => findStageBySlug(slug) ?? []), rejected, units, reopened,
    );
    return field === undefined ? {} : { [REVIEW_FINDING_DISPOSITIONS_FIELD]: field };
  };
}

// The step at a Unit's question leaves the line on the points Construction went
// on over (keepLeftOpenLine) to that checkpoint, so its answer hands on what still
// waits of it, and `line` after it. In Claude Code's terminal (gateNoticesInBox)
// both are kept, for the question's box and the hooks around it, since the agent's
// own text before a box is often never seen; elsewhere, or where `line` cannot be
// kept, the agent says them.
async function withCheckpointLines<T extends { change_notices?: string[] }>(
  pd: string, session: string, result: T, line: string | null,
): Promise<T> {
  const { gateNoticesInBox } = await import("./aidlc-plan-approval-ask.ts");
  const inBox = gateNoticesInBox(pd);
  // A line still waiting from an older question of a Unit goes, and this one takes its place.
  const kept = (inBox && joinReplyLine(pd, session, line === null ? Number.POSITIVE_INFINITY : Date.now(), isOpenPointsLine, () => line)) ||
    line === null;
  const waiting = inBox ? null : pendingPersonLines(pd, session, { which: isLeftOpenLine });
  const lines = [...(waiting?.lines ?? []), ...(kept ? [] : [line])];
  waiting?.said();
  return lines.length === 0 ? result : { ...result, change_notices: [...(result.change_notices ?? []), ...lines] };
}

// A Unit's checkpoint question comes with the line a stage's gate says of the
// review points a plain Approve leaves open (unitQuestionLine), over every
// review its one Approve decides; the waiting line then goes without the points
// it names. Not when the person's reply is already in: the line is about an
// Approve still to come. It is kept then only where the question's box shows it,
// for words that decide nothing: the question is asked after all, and once it is
// answered no hook shows the line. A line, never a check: a record that cannot be
// read says nothing.
async function withOpenPointsLine(
  pd: string, session: string, asked: ReturnType<typeof askConstructionCheckpoint>,
): Promise<ReturnType<typeof askConstructionCheckpoint>> {
  try {
    const { stages, line } = unitQuestionLine(pd, asked.unit);
    if (asked.earlier_reply !== undefined) {
      return await withCheckpointLines(pd, session, asked, line !== null && unitLineGoesInBox(pd, line) ? line : null);
    }
    if (line !== null) leaveNamedPointsToQuestion(pd, stages, asked.unit, session);
    return await withCheckpointLines(pd, session, asked, line);
  } catch {
    return asked;
  }
}

async function handleCheckpoint(args: string[]): Promise<void> {
  // The person said to approve the Unit as it is over a review that did not
  // finish; verify reads it, and the engine checks their words are on record.
  const overUnfinishedReview = args.includes("--over-unfinished-review");
  // The same over the Unit's check that did not pass.
  const overFailedCheck = args.includes("--over-failed-check");
  // The person's Override at a blocking check on the Unit, retried as the refusal names it.
  const overrideBlockingSensors = args.includes("--override-blocking-sensors");
  const flagArgs = args.filter((arg) =>
    arg !== "--over-unfinished-review" && arg !== "--over-failed-check" && arg !== "--override-blocking-sensors");
  const flags = parseFlags(flagArgs);
  if (overrideBlockingSensors && flags.action !== "verify") {
    error("checkpoint --override-blocking-sensors goes with --action verify.");
  }
  if (overUnfinishedReview && flags.action !== "verify") {
    error("checkpoint --over-unfinished-review goes with --action verify.");
  }
  if (overFailedCheck && flags.action !== "verify") {
    error("checkpoint --over-failed-check goes with --action verify.");
  }
  if (flags["timeout-ms"] !== undefined && flags.action !== "verify") {
    error("checkpoint --timeout-ms goes with --action verify.");
  }
  if (flags["check-cmd"] !== undefined) {
    error("checkpoint no longer accepts --check-cmd. " + verificationCommandRecovery() + " Run checkpoint --action verify without --check-cmd.");
  }
  refuseUnknownFlags("checkpoint", flags, CHECKPOINT_FLAGS);
  if (!flags.unit) error("checkpoint requires --unit <name>");
  const kind = flags.kind ?? "unit";
  const checkpointKind = CHECKPOINT_KINDS.find((known) => known === kind);
  if (checkpointKind === undefined) {
    error(`checkpoint --kind must be ${CHECKPOINT_KINDS.join(" or ")}`);
  }
  const pd = resolveProjectDir(projectDir);
  // A checkpoint decision is the chat's step on the work; its status is a read.
  if ((flags.action ?? "status") !== "status") chatTookStepHere(pd);
  let result: ReturnType<typeof resolveConstructionCheckpoint>;
  let asked: string | null = null;
  switch (flags.action ?? "status") {
    case "status":
      result = resolveConstructionCheckpoint(pd, flags.unit, checkpointKind);
      break;
    case "ask":
      asked = checkpointSession(pd, flags.session, true);
      result = await withOpenPointsLine(pd, asked, askConstructionCheckpoint(pd, flags.unit, checkpointKind, asked));
      break;
    case "verify":
      result = await verifyConstructionCheckpoint(
        pd, flags.unit, checkpointKind, {
          overUnfinishedReview, overFailedCheck, message: flags.message,
          overrideBlockingSensors, userInput: flags["user-input"],
          timeoutMs: flags["timeout-ms"] === undefined ? undefined : Number(flags["timeout-ms"]),
        },
      );
      // No question follows a check that did not pass, so what waits for it is said here.
      if (!result.verified) {
        try {
          result = await withCheckpointLines(pd, checkpointSession(pd, flags.session, false), result, null);
        } catch {
          // A line, never a check: the answer stands without it.
        }
      }
      break;
    case "approve":
      result = approveConstructionCheckpoint(
        pd, flags.unit, checkpointKind, flags["user-input"], checkpointSession(pd, flags.session, flags["user-input"] !== undefined),
        checkpointFindingDispositions(pd, flagArgs), flags.message,
      );
      break;
    case "reject":
      result = rejectConstructionCheckpoint(
        pd, flags.unit, checkpointKind, flags["user-input"] ?? "", flags.reason ?? "", checkpointSession(pd, flags.session, true),
        flags.message, checkpointRejectedFindings(pd, flagArgs),
      );
      break;
    default:
      error(`checkpoint --action must be one of: ${CHECKPOINT_ACTIONS.join(", ")}`);
  }
  console.log(JSON.stringify(result));
  if (flags.action === "verify" && !result.verified && !result.check_not_passed) process.exitCode = 1;
  // The checkpoint's question ends the turn: where a hook shows the lines kept
  // for the reply, the shell hook after this call shows them, above its box, but
  // for the Unit's own line when the box itself shows it (unitLineGoesInBox).
  // When the person's reply is already in, no box opens, and the lines wait for
  // the next question, the gate's box or the turn's end, as they do when this
  // cannot be read.
  if (asked !== null && !("earlier_reply" in result) && !isReadOnlyEngineProbe()) {
    try {
      const { gateNoticesInBox } = await import("./aidlc-plan-approval-ask.ts");
      if (gateNoticesInBox(pd)) {
        const waits = pendingPersonLines(pd, asked, { replyOnly: true, which: isOpenPointsLine }).lines;
        showReplyLinesWithThisCall(pd, asked, { unitLine: !waits.every((line) => unitLineGoesInBox(pd, line)) });
      }
    } catch {
      // The question is already out; the lines wait as above.
    }
  }
}

function handleSwarmCheckpoint(args: string[]): void {
  const flags = parseFlags(args);
  refuseUnknownFlags("swarm-checkpoint", flags, SWARM_CHECKPOINT_FLAGS);
  const batch = Number(flags.batch);
  if (!Number.isSafeInteger(batch) || batch < 1) error("swarm-checkpoint requires --batch <positive integer>");
  const units = (flags.units ?? "").split(",").map((unit) => unit.trim()).filter(Boolean);
  if (units.length === 0) error("swarm-checkpoint requires --units <comma-separated names>");
  const pd = resolveProjectDir(projectDir);
  let result: ReturnType<typeof resolveSwarmCheckpoint>;
  switch (flags.action ?? "status") {
    case "status":
      result = resolveSwarmCheckpoint(pd, batch, units);
      break;
    case "ask":
      result = askSwarmCheckpoint(pd, batch, units, checkpointSession(pd, flags.session, true));
      break;
    case "approve":
      result = approveSwarmCheckpoint(
        pd, batch, units, flags["user-input"], checkpointSession(pd, flags.session, flags["user-input"] !== undefined),
        checkpointFindingDispositions(pd, args), flags.message,
      );
      break;
    case "reject":
      result = rejectSwarmCheckpoint(
        pd, batch, units, flags["user-input"] ?? "", flags.reason ?? "", checkpointSession(pd, flags.session, true), flags.message,
        checkpointRejectedFindings(pd, args),
      );
      break;
    default:
      error(`swarm-checkpoint --action must be one of: ${SWARM_CHECKPOINT_ACTIONS.join(", ")}`);
  }
  console.log(JSON.stringify(result));
}

// --- Usage ---

// What `--help` prints (#2449), from the same value lists the subcommands
// check, so the usage cannot drift from what they accept.
function boltUsage(subcommand: string | undefined): string {
  const invoke = (verb: string) => aidlcDispatcherInvocation(`bolt ${verb}`);
  const selector = "--intent <intent>, --space <space>";
  const pin = "--pinned-oid <40-hex> --attempt-generation <n> --pin-id <uuid> (all three or none)";
  const mergeHold = (verb: string, effect: string) => [
    `${invoke(verb)} --slug <kebab-slug>`,
    `  ${effect} Options: ${selector}`,
  ];
  const usage: Record<string, string[]> = {
    start: [
      `${invoke("start")} --name <bolt-name or csv> --batch <n>`,
      "  Records that a Bolt, or a parallel batch named as a comma-separated list, started. Required: --name, --batch.",
      "  --worktree --slug <kebab-slug>: one Bolt only; forks its state and audit into its worktree.",
      `  Options: --walking-skeleton true|false, --repo <name>, ${selector}`,
    ],
    complete: [
      `${invoke("complete")} --name <bolt-name or csv> --batch <n>`,
      "  Records that a Bolt, or a parallel batch, completed. Required: --name, --batch.",
      "  --merge --slug <kebab-slug>: one Bolt only; merges its state and audit back first.",
      `  Options: --repo <name>, ${selector}`,
    ],
    fail: [
      `${invoke("fail")} --name <failed-bolt> --error <summary>`,
      "  Records that a Bolt failed. Required: --name, --error.",
      "  Options: --slug <kebab-slug>, --succeeded-siblings <csv>",
    ],
    abort: [
      `${invoke("abort")} --name <bolt-name> --slug <kebab-slug> --reason <text>`,
      "  Records that the person stopped a Bolt. Required: --name, --slug, --reason.",
      "  --discard: parks the attempt in Git, then removes its worktree.",
      `  Options: --repo <name>, ${selector}`,
    ],
    "set-autonomy": [
      `${invoke("set-autonomy")} --mode ${AUTONOMY_MODES.join("|")}`,
      "  Sets the Construction autonomy mode. Required: --mode.",
    ],
    checkpoint: [
      `${invoke("checkpoint")} --unit <name> [--action ${CHECKPOINT_ACTIONS.join("|")}] [--override-blocking-sensors --user-input <choice>]`,
      "  The Unit's Construction checkpoint. Required: --unit. --action defaults to status.",
      `  --kind: ${CHECKPOINT_KINDS.join(", ")} (default unit). --over-unfinished-review, --over-failed-check and --timeout-ms <milliseconds> go with --action verify.`,
      "  Options: --session <id>, --user-input <the person's words>, --reason <text> (reject),",
      "  --message <id> (approve, reject: the person's message the choice was read from)",
      `  ${FINDING_FLAGS_USAGE}`,
    ],
    "swarm-checkpoint": [
      `${invoke("swarm-checkpoint")} --batch <n> --units <unit,unit> [--action ${SWARM_CHECKPOINT_ACTIONS.join("|")}]`,
      "  A swarm batch's checkpoint. Required: --batch, --units. --action defaults to status.",
      "  Options: --session <id>, --user-input <the person's words>, --reason <text> (reject),",
      "  --message <id> (approve, reject: the person's message the choice was read from)",
      `  ${FINDING_FLAGS_USAGE}`,
    ],
    "dispatch-event": [
      `${invoke("dispatch-event")} --event ${DISPATCH_EVENTS.join("|")} --slug <kebab-slug>`,
      "  Records one step of a merge dispatch. Required: --event, --slug, and per event:",
      "  MERGE_DISPATCH_INVOKED: --practices-excerpt <text>",
      `  MERGE_DISPATCH_RETURNED: --strategy ${MERGE_STRATEGIES.join("|")} --target <branch> --confidence <0-1> --notes <text>`,
      "  MERGE_DISPATCH_FALLBACK: --reason <text> --defaults <text>",
      `  Options: ${pin}`,
    ],
    "hold-merge": mergeHold("hold-merge", "Holds the Bolt's merge until release-merge."),
    "release-merge": mergeHold("release-merge", "Releases a held merge."),
  };
  if (subcommand !== undefined && usage[subcommand]) return usage[subcommand].join("\n");
  return Object.values(usage).map((lines) => lines.join("\n")).join("\n\n");
}

let projectDir: string | undefined;

export async function main(argv: string[]): Promise<void> {
  // A turn Claude Code started itself is settled before this command reads a turn.
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  const rawArgs = argv;

  const filteredArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--project-dir" && i + 1 < rawArgs.length) {
      projectDir = rawArgs[i + 1];
      i++;
    } else {
      filteredArgs.push(rawArgs[i]);
    }
  }

  const subcommand = filteredArgs[0];
  if (subcommand === undefined || asksForHelp([subcommand])) printUsageAndExit(boltUsage(undefined));
  if (asksForHelp(filteredArgs.slice(1))) printUsageAndExit(boltUsage(subcommand));

  try {
    switch (subcommand) {
      case "start":
        handleStart(filteredArgs.slice(1));
        break;
      case "complete":
        handleComplete(filteredArgs.slice(1));
        break;
      case "fail":
        handleFail(filteredArgs.slice(1));
        break;
      case "abort":
        handleAbort(filteredArgs.slice(1));
        break;
      case "set-autonomy":
        handleSetAutonomy(filteredArgs.slice(1));
        break;
      case "checkpoint":
        await handleCheckpoint(filteredArgs.slice(1));
        break;
      case "swarm-checkpoint":
        handleSwarmCheckpoint(filteredArgs.slice(1));
        break;
      case "dispatch-event":
        handleDispatchEvent(filteredArgs.slice(1));
        break;
      case "hold-merge":
        handleHoldMerge(filteredArgs.slice(1));
        break;
      case "release-merge":
        handleReleaseMerge(filteredArgs.slice(1));
        break;
      default:
        error(
          `Unknown subcommand: ${subcommand}. Valid: start, complete, fail, abort, set-autonomy, checkpoint, swarm-checkpoint, dispatch-event, hold-merge, release-merge`
        );
    }
  } catch (e) {
    error(errorMessage(e));
  }
}

function error(msg: string): never {
  const pd = resolveProjectDir(projectDir);
  const command = `aidlc-bolt ${process.argv.slice(2).join(" ")}`.trim();
  emitError(pd, "aidlc-bolt", command, msg);
}

// Emit BOLT_FAILED for partial-progress recovery in --worktree / --merge
// flows. Best-effort: a failure in the audit emit itself shouldn't mask the
// original error reason, so swallow and let failJson surface the cause.
function failBolt(
  pd: string,
  name: string,
  slug: string,
  reasonEnum: string,
  detail: string
): void {
  try {
    emitAudit(pd, "BOLT_FAILED", {
      "Failed Bolt": name,
      "Bolt slug": slug,
      "Error summary": `${reasonEnum}: ${detail}`,
      ...claimAttemptFields(pd, slug),
    });
  } catch {
    /* noop — original error will surface via failJson next */
  }
}

// Print failure-envelope shape and exit non-zero. Distinct from error() above
// (which calls emitError → ERROR_LOGGED audit). This shape is consumed by
// the orchestrator's halt-and-ask prose to render machine-readable failure.
function failJson(
  stage:
    | "start-worktree"
    | "complete-merge"
    | "abort-discard"
    | "hold-merge"
    | "release-merge",
  slug: string,
  reasonEnum: string,
  detail: string
): never {
  const envelope = {
    ok: false,
    slug,
    stage,
    reason: reasonEnum,
    detail,
  };
  console.log(JSON.stringify(envelope));
  process.exit(1);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
