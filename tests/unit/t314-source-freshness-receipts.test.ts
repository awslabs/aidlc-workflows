// covers: function:workspaceSourceFingerprint, function:unclaimableIgnoredSourceKeys
// covers: function:gitCommitSourceListing
// covers: function:unmergedRootSettingsNotices
// covers: function:withRepoBaselineAdditions, function:repoBaselineAdditionField
// covers: function:withWorkspaceSourceStateCache, subcommand:aidlc-state:gate-start, subcommand:aidlc-state:revise
//
// t314 - reviewer receipts bound to workspace source state (#629).
//
// The freshness guard invalidates receipts via ARTIFACT_CREATED/UPDATED
// events for declared record artifacts - but code-generation produces
// application source OUTSIDE the record, and workspace writes deliberately
// emit no audit events. A source file could therefore change after the
// architecture reviewer recorded a terminal verdict and the stale receipt
// still satisfied the completion guard. The fix binds the receipt to a
// deterministic, bounded filesystem fingerprint shared by Git, non-Git, and
// missing-Git workspaces. The fingerprint is stamped on REVIEW_COMPLETED by
// `aidlc-log.ts review` and recomputed/compared by verifyReviewerPrecondition
// on every completion route. This file pins:
//
//   1. FINGERPRINT SEMANTICS (in-process) - deterministic; content-addressed
//      (revert restores it); sensitive to tracked edits AND untracked adds;
//      bindable off-git; never mutates the real index.
//   2. STAMPING (cli) - `review --verdict` records `Source Fingerprint` for
//      the workspace_requires stage (code-generation) and NOT for a
//      record-artifact stage (feasibility).
//   3. GUARD (cli) - approve passes while the source matches; a post-review
//      source edit refuses with the source-fingerprint-mismatch message; the
//      AIDLC_SKIP_SOURCE_FRESHNESS=1 off-switch restores the legacy pass;
//      genuinely pre-modern receipts retain migration fail-open behavior.
//   4. MULTI-UNIT ATTRIBUTION (cli) - the newest global fingerprint remains the
//      outer workspace boundary, while per-Unit manifests/snapshots bind each
//      Unit's paths. Newer validated claims may own intentional shared-file
//      integration; stale owners are invalidated individually, and changes
//      outside the fresh claims union fail closed against the stage baseline.
//
// Mechanism: MIXED - in-process import for the fingerprint pins, spawns of the
// real dist tools (log, state) for the stamping + guard rows. The guard rows
// ride the mid-ideation state fixture with NO units doc, so code-generation's
// per-unit branch resolves `none` and exercises the stage-level fallback -
// exactly the receipt path the fingerprint filter protects.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_PROCESS_CLEANUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingCleanupTimeoutMs,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, beforeEach, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  _legacyWorkspaceSourceFingerprintForTests,
  reviewedSourceRefPrefix,
  worktreePath,
  boltSlugForUnit,
  auditBlockField,
  currentSwarmSourceMergeChain,
  gitCommitSourceListing,
  guardRecoveryAskFromRefusalText,
  readAllAuditShards,
  readWorkspaceSourceSnapshot,
  sourceBaselineAuditFields,
  reviewArtifactFingerprint,
  reviewRecordDigest,
  type ReviewRecord,
  resolveStage,
  shapeSourceSnapshotIndex,
  withWorkspaceSourceStateCache,
  workspaceSourceFingerprint,
  workspaceSourceListing,
  workspaceSourcePathIsExcluded,
  writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { guardPreflight } from "../../dist/claude/.claude/tools/aidlc-state.ts";
import { broughtFilesChanged } from "../../dist/claude/.claude/tools/aidlc-brought-files.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  fixtureIntentId8,
  AIDLC_SRC,
  FIXTURES_DIR,
  cleanupTestProject,
  cleanupWorktreeFixture,
  createTestProject,
  dropRepoBaselineAdditions,
  intentsDirOf,
  resetAidlcEnv,
  seedBoltDag,
  seededAuditDir,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
  setupWorktreeFixture,
  SYNC_FOLDER_WORDS,
  syncedFolderEnv,
} from "../harness/fixtures.ts";
import { approveSuppliedCheckCommand } from "../harness/verification-command.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

// The default also governs afterAll removal of a dozen-plus worktree fixtures,
// which exceeds bun's 5s hook default under load; per-case literals stay.
setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const SWARM_TOOL = join(AIDLC_SRC, "tools", "aidlc-swarm.ts");
const WORKTREE_TOOL = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const REVIEWER = "aidlc-architecture-reviewer-agent"; // code-generation's declared reviewer

function git(dir: string, args: string[]): void {
  const r = spawnSync("git", ["-C", dir, ...args], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
  if ((r.status ?? -1) !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
  }
}

function singleGitMetadataLineForTest(raw: string): string {
  const line = raw.replace(/\r?\n$/, "");
  if (line.length === 0 || line.includes("\n") || line.includes("\r")) {
    throw new Error("expected one Git metadata line");
  }
  return line;
}

function seedGitRepo(dir: string): string {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@test"]);
  git(dir, ["config", "user.name", "t"]);
  const src = join(dir, "app.ts");
  writeFileSync(src, "export const answer = 42;\n", "utf-8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "seed"]);
  return src;
}

// Drive a state subcommand with the unrelated guards bypassed (bare fixtures
// don't satisfy them) - mirrors t205's guarded(). The source-freshness guard
// under test stays ON unless a scenario sets its own off-switch.
// The way through for a changed path that is not the person's code: they say so, and AI-DLC leaves it out.
const NOT_SOURCE = "a path that is not source (a tool's cache, a build output, a folder that is not this project's code) can be left out of the " +
  "source checks: say so and I'll do it.";

function guarded(
  proj: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { rc: number; out: string } {
  const env = { ...process.env, ...extraEnv };
  env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
  env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD = "1";
  env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS = "1";
  env.AIDLC_SKIP_REVISION_BACKSTOP = "1";
  const r = spawnSync(BUN, [STATE, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function recordReview(
  proj: string,
  stage = "code-generation",
  reviewer = REVIEWER,
  unit?: string,
  verdict = "READY",
  claimPaths?: Array<{ path: string; repo?: string }>,
  openGate = true,
  // Runs while the reviewer works: after the request, before the verdict.
  beforeVerdict?: () => void,
): void {
  // Review requests require every declared output. Seed the minimal real
  // contract in fixtures that focus on source freshness; never overwrite a
  // test's content.
  const definition = resolveStage(stage);
  if (!definition?.review_artifact) {
    throw new Error(`${stage} has no review_artifact`);
  }
  const reviewUnit =
    definition.for_each === "unit-of-work" ? unit : undefined;
  const artifactDir =
    definition.for_each === "unit-of-work"
      ? reviewUnit
        ? join(seededRecordDir(proj), "construction", reviewUnit, stage)
        : join(seededRecordDir(proj), "construction", stage)
      : join(seededRecordDir(proj), definition.phase, stage);
  mkdirSync(artifactDir, { recursive: true });
  const reviewArtifactPath = join(
    artifactDir,
    `${definition.review_artifact}.md`,
  );
  if (!existsSync(reviewArtifactPath)) {
    writeFileSync(reviewArtifactPath, `# ${definition.review_artifact}\n`, "utf-8");
  } else {
    const current = readFileSync(reviewArtifactPath, "utf-8");
    const reviewStart = current.search(/^## Review[ \t]*$/m);
    if (reviewStart !== -1) {
      writeFileSync(
        reviewArtifactPath,
        `${current.slice(0, reviewStart).replace(/\s+$/, "")}\n`,
        "utf-8",
      );
    }
  }
  if (stage === "code-generation" || stage === "functional-design") {
    mkdirSync(artifactDir, { recursive: true });
    const artifacts =
      stage === "code-generation"
        ? [
            "code-generation-plan.md",
            "unit-test-instructions.md",
            "code-summary.md",
            "traceability.json",
          ]
        : [
            "entities.md",
            "rules.md",
            "functional-spec.md",
            "traceability.json",
          ];
    for (const artifact of artifacts) {
      const path = join(artifactDir, artifact);
      if (!existsSync(path)) writeFileSync(path, `# ${artifact}\n`, "utf-8");
    }
  }
  if (stage === "code-generation" && reviewUnit) {
    const listing = workspaceSourceListing(proj);
    const writes = claimPaths ?? (listing === null
      ? []
      : [...listing.keys()].map((key) => {
          const separator = key.indexOf("\0");
          const repo = key.slice(0, separator);
          const path = key.slice(separator + 1);
          return repo.length > 0 ? { repo, path } : { path };
        }));
    writeFileSync(
      join(artifactDir, "source-manifest.json"),
      `${JSON.stringify({ stage, unit: reviewUnit, version: 1, writes }, null, 2)}\n`,
      "utf-8",
    );
  }
  const audit = readAllAuditShards(proj).replace(/\r\n/g, "\n");
  const priorRequests = audit
    .split(/\n---\n/)
    .filter((block) =>
      block.includes("**Event**: REVIEW_REQUESTED") &&
      block.includes(`**Stage**: ${stage}`) &&
      block.includes(`**Reviewer**: ${reviewer}`) &&
      (unit
        ? block.includes(`**Unit**: ${unit}`)
        : !block.includes("**Unit**:")),
    ).length;
  let iteration = String(priorRequests + 1);
  let baseArgs = [
    LOG,
    "review",
    "--stage",
    stage,
    "--reviewer",
    reviewer,
    "--iteration",
    iteration,
    "--project-dir",
    proj,
  ];
  if (unit) baseArgs.push("--unit", unit);
  let requested = spawnSync(BUN, baseArgs, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
  });
  if ((requested.status ?? -1) !== 0) {
    const expected = `${requested.stdout ?? ""}${requested.stderr ?? ""}`.match(
      /next iteration is ([1-9][0-9]*)/,
    )?.[1];
    if (expected !== undefined && expected !== iteration) {
      iteration = expected;
      baseArgs = baseArgs.map((arg, index) =>
        index > 0 && baseArgs[index - 1] === "--iteration" ? iteration : arg
      );
      requested = spawnSync(BUN, baseArgs, {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: {
          ...process.env,
          AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1",
          AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
        },
      });
    }
  }
  if ((requested.status ?? -1) !== 0) {
    throw new Error(
      `recordReview request failed: ${requested.stdout ?? ""}${requested.stderr ?? ""}`,
    );
  }
  appendFileSync(
    reviewArtifactPath,
    `\n## Review\n\n**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Iteration:** ${iteration}\n\n### Findings\n\nFixture review.\n`,
    "utf-8",
  );
  beforeVerdict?.();
  const args = [...baseArgs, "--verdict", verdict];
  const r = spawnSync(BUN, args, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
  });
  if ((r.status ?? -1) !== 0) {
    throw new Error(`recordReview failed: ${r.stdout ?? ""}${r.stderr ?? ""}`);
  }
  if (stage === "code-generation" && openGate) {
    const gate = guarded(proj, ["gate-start", stage]);
    if (!unit && verdict === "READY" && gate.rc !== 0) {
      throw new Error(`gate-start after review failed: ${gate.out}`);
    }
  }
}

// Seed a 2-unit Bolt DAG (unit-of-work-dependency.md) for the active intent's
// record, so code-generation's for_each: unit-of-work branch resolves real
// units instead of falling back to the stage-level `none` path.
function seedTwoUnitDag(proj: string): void {
  const dir = join(seededRecordDir(proj), "inception", "units-generation");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "unit-of-work-dependency.md"),
    "```yaml\nunits:\n  - name: alpha\n    depends_on: []\n  - name: beta\n    depends_on: []\n```\n",
    "utf-8",
  );
}

// A shop's test command: every run writes a new folder under .ci-runs/ and
// rewrites .coverage/, the reviewer's own run of it included.
const TEST_OUTPUT_IGNORE = ".ci-runs/\n.coverage/\n";
function testCommandRun(root: string, run: number): void {
  mkdirSync(join(root, ".ci-runs", `run-${run}`), { recursive: true });
  writeFileSync(join(root, ".ci-runs", `run-${run}`, "result.xml"), `<testsuite run="${run}"/>\n`, "utf-8");
  mkdirSync(join(root, ".coverage"), { recursive: true });
  writeFileSync(join(root, ".coverage", "lcov.info"), `TN:run-${run}\n`, "utf-8");
}

// The verdict's own refusal, read from a recordReview that could not record.
function verdictRefusal(record: () => void): string {
  try {
    record();
  } catch (error) {
    const out = (error as Error).message.replace(/^recordReview failed: /, "");
    return (JSON.parse(out.split("\n")[0]) as { error: string }).error;
  }
  throw new Error("the verdict was recorded");
}

const SOURCE_MOVED_REFUSAL =
  'Refusing REVIEW_COMPLETED for "code-generation": workspace source changed after REVIEW_REQUESTED iteration 1. ' +
  `Request it again so the reviewer reviews what is there now: \`${withCopyLaunchOptions("bun .claude/tools/aidlc-log.ts")} review --stage code-generation --reviewer ${REVIEWER}`;

function reviewRows(proj: string, event: "REVIEW_REQUESTED" | "REVIEW_COMPLETED"): string[] {
  return readAllAuditShards(proj).replace(/\r\n/g, "\n").split(/\n---\n/)
    .filter((block) => block.includes(`**Event**: ${event}`));
}

// #2244: an in-tree tool cache the project does not ignore (Jest's
// cacheDirectory inside the repo, say): untracked, rewritten by every test run,
// no Unit's work and no Unit's to claim.
function seedInTreeCache(root: string, dir = join("apps", "web", ".jest-cache")): string {
  const cache = join(root, dir);
  mkdirSync(join(cache, "jest-transform-cache-abc", "00"), { recursive: true });
  writeFileSync(join(cache, "haste-map-abc"), "\u0000haste-v1", "utf-8");
  writeFileSync(join(cache, "jest-transform-cache-abc", "00", "mod_1"), "module.exports=1;\n", "utf-8");
  writeFileSync(join(cache, "jest-transform-cache-abc", "00", "mod_1.map"), "{}\n", "utf-8");
  return cache;
}

function churnInTreeCache(cache: string): void {
  writeFileSync(join(cache, "haste-map-abc"), "\u0000haste-v2", "utf-8");
  rmSync(join(cache, "jest-transform-cache-abc", "00", "mod_1"));
  rmSync(join(cache, "jest-transform-cache-abc", "00", "mod_1.map"));
  writeFileSync(join(cache, "jest-transform-cache-abc", "00", "mod_2"), "module.exports=2;\n", "utf-8");
  writeFileSync(join(cache, "jest-transform-cache-abc", "00", "mod_2.map"), "{}\n", "utf-8");
}

// The stage's entry baseline is drawn again from the tree as it is now (the
// newest WORKFLOW_STARTED row is the boundary), then the clock moves on.
function restartBaseline(proj: string): void {
  appendAuditEntry(
    "WORKFLOW_STARTED",
    { Scope: "feature", ...sourceBaselineAuditFields(proj, "code-generation") },
    proj,
  );
  const boundarySecond = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === boundarySecond) {}
}

function reviewRequestCount(proj: string): number {
  return readAllAuditShards(proj).split(/\n---\n/).filter((block) => block.includes("**Event**: REVIEW_REQUESTED")).length;
}

function sourceRegistry(dir: string, registry: { paths?: string[]; exclude?: string[] }): void {
  writeFileSync(join(dir, ".aidlc-source-paths.json"), `${JSON.stringify({ version: 1, ...registry })}\n`, "utf-8");
}

// Rewrite the request/completion pair into the genuine pre-record appendix
// shape: no request id, no named record, and an explicit appendix boundary.
function stripFingerprintFields(proj: string): void {
  const intentsDir = join(proj, "aidlc", "spaces", "default", "intents");
  for (const intent of readdirSync(intentsDir)) {
    const auditDirPath = join(intentsDir, intent, "audit");
    if (!existsSync(auditDirPath)) continue;
    for (const f of readdirSync(auditDirPath)) {
      if (!f.endsWith(".md")) continue;
      const p = join(auditDirPath, f);
      const blocks = readFileSync(p, "utf-8").split(/\n---\n/).map((block) => {
        if (!/\*\*Event\*\*: REVIEW_(?:REQUESTED|COMPLETED)/.test(block)) {
          return block;
        }
        const stripped = block.replace(
          /^\*\*(?:Source Fingerprint|Request Source Fingerprint|Request Id|Review Record|Review Record Digest)\*\*: .*\r?\n/gm,
          "",
        );
        return `${stripped.trimEnd()}\n` +
          "**Review Appendix Artifact**: construction/code-generation/code-generation-plan.md\n" +
          "**Review Appendix Offset**: 0\n";
      });
      writeFileSync(p, blocks.join("\n---\n"), "utf-8");
    }
  }
}

function rewriteRecordedSourceBinding(proj: string, value: string): void {
  const shard = seededAuditShard(proj);
  let audit = readFileSync(shard, "utf-8");
  const completion = audit
    .split(/\n---\n/)
    .find((block) => auditBlockField(block, "Event") === "REVIEW_COMPLETED");
  if (completion === undefined) throw new Error("missing review completion");
  const relativeRecord = auditBlockField(completion, "Review Record");
  if (relativeRecord === null) throw new Error("missing review record path");
  const path = join(seededRecordDir(proj), relativeRecord);
  const record = JSON.parse(readFileSync(path, "utf-8")) as ReviewRecord;
  record.source_fingerprint = value;
  const bytes = `${JSON.stringify(record, null, 2)}\n`;
  writeFileSync(path, bytes, "utf-8");
  audit = audit.replace(
    /^\*\*Review Record Digest\*\*: .*$/m,
    `**Review Record Digest**: ${reviewRecordDigest(bytes)}`,
  );
  writeFileSync(shard, audit, "utf-8");
}

// Seed the minimum an intent registry needs for intentRepos() to resolve a
// recorded repo set: the default space's intents dir, an active-intent cursor
// naming a record that holds an aidlc-state.md, and one registry row carrying
// `repos`. This is the layout sibling auto-discovery produces at intent creation
// (resolveIntentRepoSet -> discoverSiblingRepos), so it is the DEFAULT shape,
// not an exotic one - which is what makes the exclusion scope matter.
function registerRepos(projectDir: string, repos: string[]): void {
  const intents = join(projectDir, "aidlc", "spaces", "default", "intents");
  const record = "fixture-intent";
  mkdirSync(join(intents, record), { recursive: true });
  writeFileSync(join(intents, record, "aidlc-state.md"), "# state\n", "utf-8");
  writeFileSync(join(intents, "active-intent"), `${record}\n`, "utf-8");
  writeFileSync(
    join(intents, "intents.json"),
    `${JSON.stringify([{ dirName: record, slug: "fixture", repos }], null, 2)}\n`,
    "utf-8",
  );
}

describe("t314 workspace source fingerprint (in-process)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t314-fp-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("deterministic, content-addressed, and edit-sensitive", () => {
    const src = seedGitRepo(dir);
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    writeFileSync(src, "export const answer = 43;\n", "utf-8");
    const fp2 = workspaceSourceFingerprint(dir);
    expect(fp2).not.toBe(fp1);

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    writeFileSync(join(dir, "untracked.ts"), "// new\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
    rmSync(join(dir, "untracked.ts"));
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);
  });

  test("never mutates the real index, and fingerprints non-Git workspaces", () => {
    const src = seedGitRepo(dir);
    writeFileSync(src, "export const answer = 99;\n", "utf-8");
    workspaceSourceFingerprint(dir);
    const status = spawnSync("git", ["-C", dir, "status", "--porcelain"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout;
    // The edit stays UNSTAGED (` M`) - a staged `M ` would mean the real index
    // was touched by the temp-index walk.
    expect(status).toContain(" M app.ts");
    const plain = mkdtempSync(join(tmpdir(), "t314-plain-"));
    try {
      const first = workspaceSourceFingerprint(plain);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      writeFileSync(join(plain, "app.ts"), "export const plain = true;\n");
      expect(workspaceSourceFingerprint(plain)).not.toBe(first);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("Git repository availability does not change the source identity", () => {
    const src = seedGitRepo(dir);
    const gitMetadata = `${dir}-git-metadata`;
    try {
      const withGit = workspaceSourceFingerprint(dir);
      renameSync(join(dir, ".git"), gitMetadata);
      expect(workspaceSourceFingerprint(dir)).toBe(withGit);
      writeFileSync(src, "export const answer = 100;\n");
      expect(workspaceSourceFingerprint(dir)).not.toBe(withGit);
    } finally {
      if (existsSync(gitMetadata)) {
        renameSync(gitMetadata, join(dir, ".git"));
      }
    }
  });

  test("dependency and cache trees stay outside the boundary while nested application source remains bound", () => {
    seedGitRepo(dir);
    const baseline = workspaceSourceFingerprint(dir);
    for (const name of [
      "node_modules",
      ".cache",
      ".gradle",
      ".mypy_cache",
      ".next",
      ".nuxt",
      ".pytest_cache",
      ".ruff_cache",
      ".tox",
      ".venv",
      "venv",
    ]) {
      const nested = join(dir, name, "deep");
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "volatile.js"), `generated("${name}");\n`);
    }
    expect(workspaceSourceFingerprint(dir)).toBe(baseline);

    writeFileSync(
      join(dir, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["src/build/rules.ts"] })}\n`,
    );
    const registeredBaseline = workspaceSourceFingerprint(dir);
    const application = join(dir, "src", "build", "rules.ts");
    mkdirSync(join(application, ".."), { recursive: true });
    writeFileSync(application, "export const rule = 1;\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(registeredBaseline);
  });

  test("ignored application source outside generated-output boundaries remains bound", () => {
    seedGitRepo(dir);
    writeFileSync(join(dir, ".gitignore"), "ignored-source.ts\n");
    git(dir, ["add", ".gitignore"]);
    git(dir, ["commit", "-qm", "ignore application source fixture"]);
    const ignoredSource = join(dir, "ignored-source.ts");
    writeFileSync(ignoredSource, "export const ignored = 1;\n");
    const baseline = workspaceSourceFingerprint(dir);

    writeFileSync(ignoredSource, "export const ignored = 2;\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });

  test("user-owned top-level dot-directories remain application source", () => {
    seedGitRepo(dir);
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    const workflow = join(dir, ".github", "workflows", "build.yml");
    writeFileSync(workflow, "name: build-one\n");
    const baseline = workspaceSourceFingerprint(dir);

    writeFileSync(workflow, "name: build-two\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });

  test("ignored generated output stays outside the boundary while registered ignored source remains bound", () => {
    seedGitRepo(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    writeFileSync(
      join(dir, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] }, null, 2)}\n`,
    );
    git(dir, ["add", ".gitignore", ".aidlc-source-paths.json"]);
    git(dir, ["commit", "-qm", "register ignored source"]);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "worker.js"), "export const worker = 1;\n");
    writeFileSync(join(dir, "dist", "bundle.js"), "generated(1);\n");
    const baseline = workspaceSourceFingerprint(dir);

    writeFileSync(join(dir, "dist", "bundle.js"), "generated(2);\n");
    expect(workspaceSourceFingerprint(dir)).toBe(baseline);

    writeFileSync(join(dir, "dist", "worker.js"), "export const worker = 2;\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });

  test("registered binary source under a generated-output boundary remains bound", () => {
    writeFileSync(
      join(dir, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/module.wasm"] })}\n`,
    );
    mkdirSync(join(dir, "dist"), { recursive: true });
    const module = join(dir, "dist", "module.wasm");
    writeFileSync(module, Buffer.from([0, 1, 2, 3]));
    const baseline = workspaceSourceFingerprint(dir);

    writeFileSync(module, Buffer.from([0, 1, 2, 4]));
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });

  test("dependency-name symlinks remain outside the source boundary", () => {
    writeFileSync(join(dir, "app.ts"), "export const app = true;\n");
    const external = mkdtempSync(join(tmpdir(), "t304-dependency-store-"));
    try {
      writeFileSync(join(external, "pkg.js"), "module.exports = 1;\n");
      symlinkSync(external, join(dir, "node_modules"), "dir");
      const baseline = workspaceSourceFingerprint(dir);

      writeFileSync(join(external, "pkg.js"), "module.exports = 2;\n");
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });

  test("workspace-shell and generated-output symlinks remain outside the source boundary", () => {
    writeFileSync(join(dir, "app.ts"), "export const app = true;\n");
    const shellTarget = mkdtempSync(join(tmpdir(), "t304-shell-target-"));
    const generatedTarget = mkdtempSync(join(tmpdir(), "t304-generated-target-"));
    try {
      writeFileSync(join(shellTarget, "audit.md"), "review row one\n");
      writeFileSync(join(generatedTarget, "bundle.js"), "generated(1);\n");
      symlinkSync(shellTarget, join(dir, "aidlc"), "dir");
      symlinkSync(generatedTarget, join(dir, "dist"), "dir");
      const baseline = workspaceSourceFingerprint(dir);
      expect(baseline).not.toBeNull();

      writeFileSync(join(shellTarget, "audit.md"), "review row two\n");
      writeFileSync(join(generatedTarget, "bundle.js"), "generated(2);\n");
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);
    } finally {
      rmSync(shellTarget, { recursive: true, force: true });
      rmSync(generatedTarget, { recursive: true, force: true });
    }
  });

  test("registered source beneath a generated-output symlink remains bindable", () => {
    const sourceTarget = mkdtempSync(join(tmpdir(), "t304-linked-dist-source-"));
    try {
      writeFileSync(
        join(dir, ".aidlc-source-paths.json"),
        `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
      );
      writeFileSync(join(sourceTarget, "worker.js"), "export const worker = 1;\n");
      symlinkSync(sourceTarget, join(dir, "dist"), "dir");
      const baseline = workspaceSourceFingerprint(dir);
      expect(baseline).toMatch(/^[0-9a-f]{64}$/);

      writeFileSync(join(sourceTarget, "worker.js"), "export const worker = 2;\n");
      expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
    } finally {
      rmSync(sourceTarget, { recursive: true, force: true });
    }
  });

  test("a registered alias strengthens an earlier source-only traversal of the same target", () => {
    const sourceTarget = mkdtempSync(join(tmpdir(), "t304-alias-strength-"));
    try {
      writeFileSync(
        join(dir, ".aidlc-source-paths.json"),
        `${JSON.stringify({ version: 1, paths: ["dist/module.wasm"] })}\n`,
      );
      writeFileSync(join(sourceTarget, "module.wasm"), Buffer.from([0, 1, 2, 3]));
      symlinkSync(sourceTarget, join(dir, "a-link"), "dir");
      symlinkSync(sourceTarget, join(dir, "dist"), "dir");
      const baseline = workspaceSourceFingerprint(dir);
      expect(baseline).toMatch(/^[0-9a-f]{64}$/);

      writeFileSync(join(sourceTarget, "module.wasm"), Buffer.from([0, 1, 2, 4]));
      expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
    } finally {
      rmSync(sourceTarget, { recursive: true, force: true });
    }
  });

  test("entry, directory, and dangling-symlink budgets fail closed", () => {
    const originalEntries = process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES;
    const originalDirectories = process.env.AIDLC_TEST_SOURCE_MAX_DIRECTORIES;
    const originalSymlinks = process.env.AIDLC_TEST_SOURCE_MAX_SYMLINKS;
    const restore = (
      name: string,
      value: string | undefined,
    ): void => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    try {
      process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "4";
      for (let i = 0; i < 5; i++) {
        mkdirSync(join(dir, `empty-${i}`));
      }
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);

      process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "100";
      process.env.AIDLC_TEST_SOURCE_MAX_DIRECTORIES = "3";
      mkdirSync(join(dir, "a", "b", "c"), { recursive: true });
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);

      process.env.AIDLC_TEST_SOURCE_MAX_DIRECTORIES = "100";
      process.env.AIDLC_TEST_SOURCE_MAX_SYMLINKS = "2";
      for (let i = 0; i < 3; i++) {
        symlinkSync(`missing-${i}`, join(dir, `dangling-${i}`), "file");
      }
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);

      process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "3";
      registerRepos(dir, ["repo-a"]);
      mkdirSync(join(dir, "repo-a"));
      mkdirSync(join(dir, "unrelated-a"));
      mkdirSync(join(dir, "unrelated-b"));
      expect(workspaceSourceFingerprint(dir)).toBeNull();
    } finally {
      restore("AIDLC_TEST_SOURCE_MAX_ENTRIES", originalEntries);
      restore("AIDLC_TEST_SOURCE_MAX_DIRECTORIES", originalDirectories);
      restore("AIDLC_TEST_SOURCE_MAX_SYMLINKS", originalSymlinks);
    }
  });

  test("the ignored-source registry rejects traversal, dependency, and active-harness paths", () => {
    seedGitRepo(dir);
    for (const path of [
      "../outside.ts",
      "node_modules/pkg/source.ts",
      ".claude/custom.ts",
    ]) {
      writeFileSync(
        join(dir, ".aidlc-source-paths.json"),
        `${JSON.stringify({ version: 1, paths: [path] })}\n`,
      );
      expect(workspaceSourceFingerprint(dir)).toBeNull();
    }
  });

  test("source identity excludes every installed harness root regardless of the executing harness", () => {
    seedGitRepo(dir);
    for (const [installedDir, name] of [
      [".claude", "claude"],
      [".kiro", "kiro-ide"],
    ] as const) {
      const dataDir = join(dir, installedDir, "tools", "data");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        join(dataDir, "harness.json"),
        `${JSON.stringify({ name })}\n`,
      );
      writeFileSync(
        join(dir, installedDir, "managed.ts"),
        `export const harness = ${JSON.stringify(name)};\n`,
      );
    }
    const originalHarnessDir = process.env.AIDLC_HARNESS_DIR;
    try {
      process.env.AIDLC_HARNESS_DIR = ".claude";
      const claudeFingerprint = workspaceSourceFingerprint(dir);
      const claudeListing = workspaceSourceListing(dir);
      process.env.AIDLC_HARNESS_DIR = ".kiro";
      const kiroFingerprint = workspaceSourceFingerprint(dir);
      const kiroListing = workspaceSourceListing(dir);

      expect(claudeFingerprint).not.toBeNull();
      expect(kiroFingerprint).toBe(claudeFingerprint);
      expect(kiroListing).toEqual(claudeListing);
      expect(
        [...(kiroListing?.keys() ?? [])].some(
          (path) => path.includes(".claude/") || path.includes(".kiro/"),
        ),
      ).toBe(false);

      writeFileSync(
        join(dir, ".kiro", "managed.ts"),
        "export const harness = \"changed\";\n",
      );
      expect(workspaceSourceFingerprint(dir)).toBe(kiroFingerprint);

      writeFileSync(join(dir, "app.ts"), "export const app = 2;\n");
      expect(workspaceSourceFingerprint(dir)).not.toBe(kiroFingerprint);
    } finally {
      if (originalHarnessDir === undefined) {
        delete process.env.AIDLC_HARNESS_DIR;
      } else {
        process.env.AIDLC_HARNESS_DIR = originalHarnessDir;
      }
    }
  });

  test("an unverified harness-like directory remains source under every runtime", () => {
    seedGitRepo(dir);
    mkdirSync(join(dir, ".kiro"), { recursive: true });
    const hiddenSource = join(dir, ".kiro", "application.ts");
    writeFileSync(hiddenSource, "export const application = 1;\n");
    const originalHarnessDir = process.env.AIDLC_HARNESS_DIR;
    try {
      process.env.AIDLC_HARNESS_DIR = ".claude";
      const claudeFingerprint = workspaceSourceFingerprint(dir);
      process.env.AIDLC_HARNESS_DIR = ".kiro";
      const kiroFingerprint = workspaceSourceFingerprint(dir);
      expect(kiroFingerprint).toBe(claudeFingerprint);
      expect(
        workspaceSourcePathIsExcluded(dir, ".kiro/application.ts"),
      ).toBe(false);

      writeFileSync(hiddenSource, "export const application = 2;\n");
      expect(workspaceSourceFingerprint(dir)).not.toBe(kiroFingerprint);
    } finally {
      if (originalHarnessDir === undefined) {
        delete process.env.AIDLC_HARNESS_DIR;
      } else {
        process.env.AIDLC_HARNESS_DIR = originalHarnessDir;
      }
    }
  });

  test("the source registry itself must be a regular file", () => {
    seedGitRepo(dir);
    const external = `${dir}-external-source-registry.json`;
    try {
      writeFileSync(
        external,
        `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
      );
      symlinkSync(external, join(dir, ".aidlc-source-paths.json"), "file");
      git(dir, ["add", "--", ".aidlc-source-paths.json"]);
      git(dir, ["commit", "-qm", "track symlinked source registry"]);
      const head = spawnSync(
        "git",
        ["-C", dir, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      expect(gitCommitSourceListing(dir, head, true)).toBeNull();

      writeFileSync(external, "not-json\n");
      expect(gitCommitSourceListing(dir, head, true)).toBeNull();
      rmSync(external);
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      expect(gitCommitSourceListing(dir, head, true)).toBeNull();
    } finally {
      rmSync(external, { force: true });
    }
  });

  test("a logical registry alias into a physically excluded tree is rejected", () => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", "worker.ts"),
      "export const dependency = true;\n",
    );
    symlinkSync("node_modules", join(dir, "dist"), "dir");
    writeFileSync(
      join(dir, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/worker.ts"] })}\n`,
    );
    expect(workspaceSourceFingerprint(dir)).toBeNull();
  });

  test("a registry alias cannot enter a reserved harness directory", () => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(
      join(dir, ".codex", "worker.ts"),
      "export const hidden = true;\n",
    );
    symlinkSync(".codex", join(dir, "dist"), "dir");
    writeFileSync(
      join(dir, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/worker.ts"] })}\n`,
    );
    expect(workspaceSourceFingerprint(dir)).toBeNull();
  });

  test("a registered alias cannot leave the workspace and re-enter it", () => {
    const outside = mkdtempSync(join(tmpdir(), "t314-registry-hop-"));
    try {
      mkdirSync(join(dir, "generated-src"), { recursive: true });
      writeFileSync(
        join(dir, "generated-src", "worker.js"),
        "export const worker = true;\n",
      );
      symlinkSync(
        join(dir, "generated-src"),
        join(outside, "hop"),
        "dir",
      );
      symlinkSync(join(outside, "hop"), join(dir, "dist"), "dir");
      writeFileSync(
        join(dir, ".aidlc-source-paths.json"),
        `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
      );
      expect(workspaceSourceFingerprint(dir)).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // #646 - a bare `git add -A` records an initialized submodule as a gitlink (its
  // checkout commit sha) only, so a tracked edit made INSIDE the submodule
  // without committing there leaves the gitlink - and the parent's own write-tree
  // sha - unchanged, shipping a reviewed-then-edited submodule as if nothing had
  // changed.
  test("recurses into an initialized submodule: an uncommitted edit inside it changes the fingerprint", () => {
    const subDir = mkdtempSync(join(tmpdir(), "t314-fp-sub-"));
    try {
      git(subDir, ["init", "-q"]);
      git(subDir, ["config", "user.email", "t@test"]);
      git(subDir, ["config", "user.name", "t"]);
      writeFileSync(join(subDir, "lib.ts"), "export const v = 1;\n", "utf-8");
      git(subDir, ["add", "-A"]);
      git(subDir, ["commit", "-qm", "sub init"]);

      seedGitRepo(dir);
      git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subDir, "vendor/sub"]);
      git(dir, ["commit", "-qm", "add submodule"]);

      const fp1 = workspaceSourceFingerprint(dir);
      expect(fp1).not.toBeNull();
      expect(workspaceSourceFingerprint(dir)).toBe(fp1);

      // Edit the submodule's tracked file WITHOUT committing inside it - the
      // gitlink git add -A records for the submodule stays identical.
      writeFileSync(join(dir, "vendor", "sub", "lib.ts"), "export const v = 2;\n", "utf-8");
      const fp2 = workspaceSourceFingerprint(dir);
      expect(fp2).not.toBe(fp1);

      writeFileSync(join(dir, "vendor", "sub", "lib.ts"), "export const v = 1;\n", "utf-8");
      expect(workspaceSourceFingerprint(dir)).toBe(fp1);
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS); // git submodule add is a real clone op - slower than bun's 5000ms default under load

  // #1352: a commit's listing read every initialized submodule as an empty
  // directory while the live walk read its gitlink and files, so a clean
  // checkout with a submodule could never match its own HEAD.
  test("a commit's listing reads an initialized submodule the way the live walk does", () => {
    const subDir = mkdtempSync(join(tmpdir(), "t314-commit-sub-"));
    const cloneRoot = mkdtempSync(join(tmpdir(), "t314-commit-sub-clone-"));
    try {
      git(subDir, ["init", "-q"]);
      git(subDir, ["config", "user.email", "t@test"]);
      git(subDir, ["config", "user.name", "t"]);
      writeFileSync(join(subDir, "lib.ts"), "export const v = 1;\n", "utf-8");
      git(subDir, ["add", "-A"]);
      git(subDir, ["commit", "-qm", "sub init"]);
      seedGitRepo(dir);
      git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subDir, "vendor/sub"]);
      git(dir, ["commit", "-qm", "add submodule"]);
      const head = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
      }).stdout.trim();
      const entries = (listing: Map<string, string> | null) => [...(listing ?? new Map()).entries()].sort();

      const committed = gitCommitSourceListing(dir, head, true);
      expect(committed?.get("\0vendor/sub/lib.ts")).toBeDefined();
      expect(committed?.get("\0vendor/sub")).toMatch(/^160000 [0-9a-f]{40,64}$/);
      expect(entries(committed)).toEqual(entries(workspaceSourceListing(dir)));

      writeFileSync(join(dir, "vendor", "sub", "lib.ts"), "export const v = 2;\n", "utf-8");
      expect(workspaceSourceListing(dir)?.get("\0vendor/sub/lib.ts"))
        .not.toBe(committed?.get("\0vendor/sub/lib.ts"));
      expect(entries(gitCommitSourceListing(dir, head, true))).toEqual(entries(committed));

      // A clone that leaves the submodule uninitialized has an empty directory
      // there, and both walks read it the same way.
      const clone = join(cloneRoot, "app");
      const cloned = spawnSync("git", ["clone", "-q", dir, clone], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
      });
      expect(cloned.status, cloned.stderr).toBe(0);
      const cloneCommitted = gitCommitSourceListing(clone, head, true);
      expect(cloneCommitted?.has("\0vendor/sub/lib.ts")).toBe(false);
      expect(entries(cloneCommitted)).toEqual(entries(workspaceSourceListing(clone)));
    } finally {
      rmSync(subDir, { recursive: true, force: true });
      rmSync(cloneRoot, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an initialized submodule keeps the same fingerprint and gitlink listing without Git on PATH", () => {
    const subDir = mkdtempSync(join(tmpdir(), "t314-fp-sub-nogit-"));
    const noGitPath = mkdtempSync(join(tmpdir(), "t314-empty-path-"));
    try {
      git(subDir, ["init", "-q"]);
      git(subDir, ["config", "user.email", "t@test"]);
      git(subDir, ["config", "user.name", "t"]);
      writeFileSync(join(subDir, "lib.ts"), "export const v = 1;\n", "utf-8");
      git(subDir, ["add", "-A"]);
      git(subDir, ["commit", "-qm", "sub init"]);

      seedGitRepo(dir);
      git(dir, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        subDir,
        "vendor/sub",
      ]);
      git(dir, ["commit", "-qm", "add submodule"]);
      const nestedDir = join(dir, "vendor", "sub");
      git(nestedDir, ["checkout", "-q", "--detach"]);
      git(nestedDir, ["config", "pack.indexVersion", "1"]);
      git(nestedDir, ["gc", "--prune=now"]);

      const baseline = workspaceSourceFingerprint(dir);
      const nestedHead = spawnSync(
        "git",
        ["-C", nestedDir, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();
      expect(baseline).not.toBeNull();
      expect(nestedHead).toMatch(/^[0-9a-f]{40,64}$/);

      const gitProbe = spawnSync("git", ["--version"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...process.env, PATH: noGitPath },
      });
      expect(gitProbe.status ?? -1).not.toBe(0);

      const libPath = join(AIDLC_SRC, "tools", "aidlc-lib.ts");
      const child = spawnSync(
        BUN,
        [
          "-e",
          [
            `const lib = await import(${JSON.stringify(libPath)});`,
            `const project = ${JSON.stringify(dir)};`,
            "const listing = lib.workspaceSourceListing(project);",
            "console.log(JSON.stringify({",
            "  fingerprint: lib.workspaceSourceFingerprint(project),",
            '  gitlink: listing?.get("\\0vendor/sub") ?? null,',
            "}));",
          ].join("\n"),
        ],
        {
          encoding: "utf-8",
          env: { ...process.env, PATH: noGitPath },
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        },
      );
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({
        fingerprint: baseline,
        gitlink: `160000 ${nestedHead}`,
      });

      const marker = singleGitMetadataLineForTest(
        readFileSync(join(nestedDir, ".git"), "utf-8"),
      );
      expect(marker.startsWith("gitdir: ")).toBe(true);
      const pointer = marker.slice("gitdir: ".length);
      const nestedGitDir = isAbsolute(pointer)
        ? pointer
        : resolvePath(nestedDir, pointer);
      const headPath = join(nestedGitDir, "HEAD");
      const originalHead = readFileSync(headPath, "utf-8");
      writeFileSync(headPath, `${"a".repeat(41)}\n`);
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      writeFileSync(headPath, `${"a".repeat(64)}\n`);
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      writeFileSync(headPath, `${"0".repeat(40)}\n`);
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      writeFileSync(headPath, originalHead);
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);

      const configPath = join(nestedGitDir, "config");
      const originalConfig = readFileSync(configPath, "utf-8");
      writeFileSync(
        configPath,
        `${originalConfig}\n[extensions "ignored"]\n\tobjectFormat = sha256\n`,
      );
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);
      const versionOneConfig = originalConfig.replace(
        /repositoryformatversion\s*=\s*0/i,
        "repositoryformatversion = 1",
      );
      expect(versionOneConfig).not.toBe(originalConfig);
      writeFileSync(
        configPath,
        `${versionOneConfig}\n[extensions]\n\tunknownFeature = true\n`,
      );
      expect(workspaceSourceFingerprint(dir)).toBeNull();
      writeFileSync(configPath, originalConfig);
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);
    } finally {
      rmSync(subDir, { recursive: true, force: true });
      rmSync(noGitPath, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a nested linked worktree resolves shared branch refs from commondir", () => {
    const repo = mkdtempSync(join(tmpdir(), "t314-linked-origin-"));
    try {
      seedGitRepo(repo);
      const linked = join(dir, "linked");
      git(repo, [
        "worktree",
        "add",
        "-q",
        "-b",
        "linked-source",
        linked,
      ]);
      const linkedHead = spawnSync(
        "git",
        ["-C", linked, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();
      writeFileSync(
        join(repo, "app.ts"),
        "export const answer = 43;\n",
        "utf-8",
      );
      git(repo, ["add", "app.ts"]);
      git(repo, ["commit", "-qm", "advance main"]);
      const otherHead = spawnSync(
        "git",
        ["-C", repo, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();

      const marker = singleGitMetadataLineForTest(
        readFileSync(join(linked, ".git"), "utf-8"),
      );
      const pointer = marker.slice("gitdir: ".length);
      const linkedGitDir = isAbsolute(pointer)
        ? pointer
        : resolvePath(linked, pointer);
      mkdirSync(join(linkedGitDir, "refs", "heads"), { recursive: true });
      writeFileSync(
        join(linkedGitDir, "refs", "heads", "linked-source"),
        `${otherHead}\n`,
      );
      expect(workspaceSourceListing(dir)?.get("\0linked")).toBe(
        `160000 ${linkedHead}`,
      );

      const commonPath = join(linkedGitDir, "commondir");
      const originalCommon = readFileSync(commonPath, "utf-8");
      writeFileSync(commonPath, "missing-common-dir\n");
      expect(workspaceSourceListing(dir)).toBeNull();
      writeFileSync(commonPath, originalCommon);
      expect(workspaceSourceListing(dir)?.get("\0linked")).toBe(
        `160000 ${linkedHead}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #646 - reproduction. Without `-z`, git's default core.quotePath wraps a path
  // containing a non-ASCII byte (or other "unusual" character) in double quotes
  // and C-escapes it in `ls-files -s` output (e.g. `"vendor/caf\303\251"`);
  // parsed as a literal string, that quoted-and-escaped text never resolves to
  // the real on-disk directory, so the submodule is silently skipped and a
  // reviewed-then-edited submodule at such a path ships unreviewed.
  test("detects a submodule at a non-ASCII path (git core.quotePath) via -z, not the default quoted form", () => {
    const subDir = mkdtempSync(join(tmpdir(), "t314-fp-sub-"));
    try {
      git(subDir, ["init", "-q"]);
      git(subDir, ["config", "user.email", "t@test"]);
      git(subDir, ["config", "user.name", "t"]);
      writeFileSync(join(subDir, "lib.ts"), "export const v = 1;\n", "utf-8");
      git(subDir, ["add", "-A"]);
      git(subDir, ["commit", "-qm", "sub init"]);

      seedGitRepo(dir);
      git(dir, [
        "-c", "protocol.file.allow=always",
        "submodule", "add", "-q", subDir, "vendor/café-módulo",
      ]);
      git(dir, ["commit", "-qm", "add accented-path submodule"]);

      const fp1 = workspaceSourceFingerprint(dir);
      expect(fp1).not.toBeNull();

      writeFileSync(
        join(dir, "vendor", "café-módulo", "lib.ts"),
        "export const v = 2;\n",
        "utf-8",
      );
      const fp2 = workspaceSourceFingerprint(dir);
      expect(fp2).not.toBe(fp1);
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Both old package-local caches and the new engine directory must stay out
  // of source identity. Match their full record-tree shape, never the leaf
  // name alone: unrelated application dot directories remain real source.
  test.each([".aidlc-engine/sensors", ".aidlc-sensors"])("excludes a nested %s cache (any depth), but not real nested source", (sensorPath) => {
    const src = seedGitRepo(dir);
    const fp1 = workspaceSourceFingerprint(dir);

    // Legacy engine-written sensor cache, nested under a monorepo subpackage -
    // not at the workspace root. The `services/backend` tsconfig anchor gave the
    // cache its own `aidlc/spaces/<space>/intents/` root.
    const cache = join(
      dir, "services", "backend", "aidlc", "spaces", "default", "intents", sensorPath,
    );
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "tsbuildinfo"), "cache\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    // The per-record form (an active intent) resolves one level deeper and is
    // excluded by the same rule.
    const recordCache = join(
      dir, "services", "backend", "aidlc", "spaces", "default", "intents",
      "add-login-ab12cd34", sensorPath, "code-generation",
    );
    mkdirSync(recordCache, { recursive: true });
    writeFileSync(join(recordCache, "required-sections-1.md"), "finding\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    // A REAL nested source file at the same depth DOES change the fingerprint
    // - proves the exclusion targets exactly the cache, not the whole
    // subdirectory tree.
    writeFileSync(join(dir, "services", "backend", "main.ts"), "export const x = 1;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);

    // Sanity: the original top-level tracked file is still part of the tree
    // (the exclusion did not accidentally swallow real root-level content).
    expect(existsSync(src)).toBe(true);
  });

  // A bare leaf-name exclusion would hide real application source with the
  // same directory name. Its edits and deletions must change the fingerprint.
  test("a .aidlc-engine/sensors directory outside the engine's cache path is real source", () => {
    seedGitRepo(dir);
    mkdirSync(join(dir, "src", ".aidlc-engine/sensors"), { recursive: true });
    const shipped = join(dir, "src", ".aidlc-engine/sensors", "shipped.ts");
    writeFileSync(shipped, "export const rule = 1;\n", "utf-8");

    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();

    // Editing it must move the fingerprint - it is application source that no
    // reviewer signed off on otherwise.
    writeFileSync(shipped, "export const rule = 2;\n", "utf-8");
    const fp2 = workspaceSourceFingerprint(dir);
    expect(fp2).not.toBe(fp1);

    // Deleting it must move it too: the leaf-name exclusion hid removals as
    // well as edits.
    rmSync(shipped);
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp2);
  });

  // #646 - a configured `clean` filter runs as content enters the index, so a
  // tree sha hashes the FILTERED bytes. A lossy filter mapped two different
  // worktrees onto one fingerprint, and the stage executes against the bytes the
  // reviewer read - so a reviewed-then-edited file shipped with a matching
  // receipt.
  test("a lossy clean filter cannot collapse two worktrees onto one fingerprint", () => {
    const src = seedGitRepo(dir);
    // Lossy by construction: it drops trailing whitespace on the way in. The
    // driver has to live in the reader's own config - a .gitattributes alone is
    // inert - which is why this is not injectable by pushing to the repo.
    git(dir, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(dir, ".gitattributes"), "app.ts filter=tidy\n", "utf-8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "filter"]);

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();

    // Same content to the filter, DIFFERENT bytes on disk.
    writeFileSync(src, "export const answer = 42;   \n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);

    // Restoring the exact bytes restores the fingerprint - still content
    // addressed, not a one-way invalidation.
    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    // And a real semantic edit still moves it (the filter path did not become
    // the only thing being compared).
    writeFileSync(src, "export const answer = 43;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  test("live identity binds an external symlink while commit reconstruction stays tree-only during target mutation", () => {
    seedGitRepo(dir);
    git(dir, ["config", "core.symlinks", "true"]);
    git(dir, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(dir, ".gitattributes"), "*.link filter=tidy\n", "utf-8");
    const external = `${dir}-external-target.txt`;
    try {
      writeFileSync(external, "external v1\n", "utf-8");
      symlinkSync(external, join(dir, "outside.link"), "file");
      git(dir, ["add", "--", ".gitattributes", "outside.link"]);
      git(dir, ["commit", "-qm", "tracked filtered symlink"]);
      const head = spawnSync(
        "git",
        ["-C", dir, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();
      const fp = workspaceSourceFingerprint(dir);
      const committedBefore = gitCommitSourceListing(dir, head, true);
      expect(fp).not.toBeNull();
      expect(committedBefore?.has("\0outside.link")).toBe(true);
      expect(committedBefore?.has("\0outside.link@target")).toBe(false);

      writeFileSync(external, "external v2\n", "utf-8");
      expect(workspaceSourceFingerprint(dir)).not.toBe(fp);
      const committedAfter = gitCommitSourceListing(dir, head, true);
      expect([...(committedAfter ?? new Map()).entries()]).toEqual([
        ...(committedBefore ?? new Map()).entries(),
      ]);
    } finally {
      rmSync(external, { force: true });
    }
  });

  test("commit reconstruction survives a cat-file header on the 64 KiB refill boundary", () => {
    // Regression: the batch reader kept subarray VIEWS of its refillable
    // buffer while assembling a header line, so a header spanning the 64 KiB
    // refill boundary was corrupted by the refill and the whole listing came
    // back null. Size the first blob so the second record's header straddles
    // the boundary exactly: header bytes = 40-hex oid + " blob " + digits +
    // LF, then content + LF.
    const digits = 5;
    const headerBytes = 40 + 1 + 4 + 1 + digits + 1;
    for (const headerStart of [65536 - 20, 65536 - 1]) {
      const repo = mkdtempSync(join(tmpdir(), "t314-refill-boundary-"));
      try {
        const firstSize = headerStart - headerBytes - 1;
        expect(String(firstSize)).toHaveLength(digits);
        writeFileSync(join(repo, "a.ts"), "x".repeat(firstSize), "utf-8");
        // The tail blob must overflow the next full 64 KiB refill so the
        // refill rewrites the bytes the spanning header still references.
        writeFileSync(
          join(repo, "b.ts"),
          `// tail\n${"y".repeat(128 * 1024)}\n`,
          "utf-8",
        );
        git(repo, ["init", "-q"]);
        git(repo, ["config", "user.email", "t@test"]);
        git(repo, ["config", "user.name", "t"]);
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-qm", "boundary"]);
        const head = spawnSync(
          "git",
          ["-C", repo, "rev-parse", "HEAD"],
          { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
        ).stdout.trim();
        const listing = gitCommitSourceListing(repo, head, true);
        expect(listing, `header at ${headerStart}`).not.toBeNull();
        expect(listing?.has("\0a.ts")).toBe(true);
        expect(listing?.has("\0b.ts")).toBe(true);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  test("commit reconstruction ignores mutable smudge output", () => {
    seedGitRepo(dir);
    const external = mkdtempSync(join(tmpdir(), "t314-smudge-listing-"));
    try {
      const script = join(external, "smudge.mjs");
      const payload = join(external, "payload.txt");
      writeFileSync(
        script,
        [
          'import { readFileSync } from "node:fs";',
          "process.stdin.resume();",
          "process.stdin.on('end', () => {",
          "  process.stdout.write(readFileSync(process.argv.at(-1)));",
          "});",
          "",
        ].join("\n"),
      );
      writeFileSync(payload, "SMUDGED-ONE\n");
      git(dir, [
        "config",
        "filter.mutable.smudge",
        `"${process.execPath}" "${script}" "${payload}"`,
      ]);
      writeFileSync(join(dir, ".gitattributes"), "app.ts filter=mutable\n");
      git(dir, ["add", "--", ".gitattributes", "app.ts"]);
      git(dir, ["commit", "-qm", "track smudged source"]);
      const head = spawnSync(
        "git",
        ["-C", dir, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();

      const before = gitCommitSourceListing(dir, head, true);
      expect(before).not.toBeNull();
      writeFileSync(payload, "SMUDGED-TWO\n");
      const after = gitCommitSourceListing(dir, head, true);
      expect([...(after ?? new Map()).entries()]).toEqual([
        ...(before ?? new Map()).entries(),
      ]);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });

  test("commit reconstruction preserves a batch header split at the 64 KiB refill boundary", () => {
    git(dir, ["init", "-q", "--object-format=sha1"]);
    git(dir, ["config", "user.email", "t@test"]);
    git(dir, ["config", "user.name", "t"]);
    const first = Buffer.alloc(65_482, 0x61);
    const second = Buffer.alloc(65_482, 0x62);
    const third = Buffer.from("tail\n");
    const paths = [
      "a-boundary.bin",
      "b-split-header.bin",
      "c-refill.bin",
    ] as const;
    for (const [path, bytes] of [
      [paths[0], first],
      [paths[1], second],
      [paths[2], third],
    ] as const) {
      writeFileSync(join(dir, path), bytes);
    }
    git(dir, ["add", "--", ...paths]);
    git(dir, ["commit", "-qm", "batch boundary"]);
    const head = spawnSync(
      "git",
      ["-C", dir, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const oids = paths.map((path) =>
      spawnSync(
        "git",
        ["-C", dir, "rev-parse", `${head}:${path}`],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim()
    );
    const responseBytes = (oid: string, bytes: Buffer): number =>
      Buffer.byteLength(`${oid} blob ${bytes.length}\n`, "ascii") +
      bytes.length +
      1;
    const firstResponseBytes = responseBytes(oids[0], first);
    const secondResponseBytes = responseBytes(oids[1], second);
    const thirdResponseBytes = responseBytes(oids[2], third);

    // The first response leaves byte 65,535 as the first byte of the second
    // header. The next full refill reaches the third header and overwrites that
    // borrowed buffer position, so a non-owning partial-line slice is corrupted.
    expect(oids.every((oid) => /^[0-9a-f]{40}$/.test(oid))).toBe(true);
    expect(firstResponseBytes).toBe(64 * 1024 - 1);
    expect(secondResponseBytes).toBe(64 * 1024 - 1);
    expect(secondResponseBytes - 1 + thirdResponseBytes).toBeGreaterThanOrEqual(
      64 * 1024,
    );
    expect(oids[1][0]).not.toBe(oids[2][1]);

    const listing = gitCommitSourceListing(dir, head, true);
    expect([...(listing ?? new Map()).entries()]).toEqual(
      paths.map((path, index) => [
        `\0${path}`,
        `100644 ${createHash("sha256")
          .update([first, second, third][index])
          .digest("hex")}`,
      ]),
    );
  });

  test("commit reconstruction never reads a symlinked worktree metadata target", () => {
    seedGitRepo(dir);
    const external = `${dir}-external-worktree-meta.json`;
    try {
      mkdirSync(join(dir, ".aidlc"), { recursive: true });
      writeFileSync(external, `${JSON.stringify({ repoSelector: null })}\n`);
      symlinkSync(
        external,
        join(dir, ".aidlc", "worktree-meta.json"),
        "file",
      );
      git(dir, ["add", "--", ".aidlc/worktree-meta.json"]);
      git(dir, ["commit", "-qm", "track symlinked worktree metadata"]);
      const head = spawnSync(
        "git",
        ["-C", dir, "rev-parse", "HEAD"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout.trim();
      const before = gitCommitSourceListing(dir, head, false);
      expect(before?.has("\0.aidlc/worktree-meta.json")).toBe(true);
      expect(before?.has("\0.aidlc/worktree-meta.json@target")).toBe(false);

      writeFileSync(external, "not-json\n");
      const after = gitCommitSourceListing(dir, head, false);
      expect([...(after ?? new Map()).entries()]).toEqual([
        ...(before ?? new Map()).entries(),
      ]);
    } finally {
      rmSync(external, { force: true });
    }
  });

  // #646 - the gate deciding whether to run the precise `check-attr`
  // scan read only TRACKED `.gitattributes` plus `<dir>/.git/info/attributes`,
  // and asked for `core.attributesFile` without `-C <repo>`. Every missed
  // source is a false pass in the direction that matters: the filter really
  // runs, the tree hashes filtered bytes, and the raw supplement that would
  // have caught the difference is never computed.
  test("core.attributesFile in the repo's own local config binds raw bytes", () => {
    const src = seedGitRepo(dir);
    git(dir, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    const attrs = join(dir, "outside-attributes");
    writeFileSync(attrs, "app.ts filter=tidy\n", "utf-8");
    // Local to THIS repository: a bare `git config` run in the engine's own
    // process never reads it.
    git(dir, ["config", "core.attributesFile", attrs]);

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();
    writeFileSync(src, "export const answer = 42;   \n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  test("an ignored worktree .gitattributes file still binds raw bytes", () => {
    const src = seedGitRepo(dir);
    git(dir, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(dir, ".git", "info", "exclude"), ".gitattributes\n", "utf-8");
    writeFileSync(join(dir, ".gitattributes"), "app.ts filter=tidy\n", "utf-8");

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();
    writeFileSync(src, "export const answer = 42;   \n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  test("a process-only clean filter cannot collapse two worktrees", () => {
    const src = seedGitRepo(dir);
    const filter = join(dir, "filter-process.mjs");
    writeFileSync(filter, String.raw`
let input = Buffer.alloc(0);
let phase = "hello";
let content = [];
const pkt = (s) => Buffer.concat([Buffer.from((Buffer.byteLength(s) + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
const send = (...parts) => process.stdout.write(Buffer.concat(parts));
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const n = Number.parseInt(input.subarray(0, 4).toString(), 16);
    if (n === 0) {
      input = input.subarray(4);
      if (phase === "hello") {
        send(pkt("git-filter-server\n"), pkt("version=2\n"), pkt("capability=clean\n"), Buffer.from("0000"));
        phase = "request";
      } else if (phase === "request") {
        phase = "content";
      } else {
        const cleaned = Buffer.concat(content).toString().replace(/[ \t]+$/gm, "");
        send(pkt("status=success\n"), Buffer.from("0000"), pkt(cleaned), Buffer.from("00000000"));
        content = [];
        phase = "request";
      }
      continue;
    }
    if (!Number.isFinite(n) || n < 4 || input.length < n) break;
    const payload = input.subarray(4, n);
    input = input.subarray(n);
    if (phase === "content") content.push(payload);
  }
});
`, "utf-8");
    git(dir, ["config", "filter.tidy.process", `"${process.execPath}" "${filter}"`]);
    writeFileSync(join(dir, ".gitattributes"), "app.ts filter=tidy\n", "utf-8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "process filter"]);

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();
    writeFileSync(src, "export const answer = 42;   \n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Git's built-in `$Id$` conversion needs no driver at all, so scanning for
  // `filter=` alone missed it while it collapsed worktrees just the same.
  test("the built-in ident conversion cannot collapse two worktrees", () => {
    const src = seedGitRepo(dir);
    writeFileSync(join(dir, ".gitattributes"), "app.ts ident\n", "utf-8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "ident"]);

    writeFileSync(src, "const id = '$Id: aaaaaaa $';\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();
    // Both clean back to a bare `$Id$`, so the indexed blob is byte-identical.
    writeFileSync(src, "const id = '$Id: bbbbbbb $';\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  // #646 - `git ls-files -s -z` ran on the default spawn buffer. A large
  // index overran it, the call failed with ENOBUFS, the submodule and
  // clean-filter scans were skipped, and the bare tree sha came back as if the
  // repository had neither.
  test("a large index does not silently drop the clean-filter binding", () => {
    const src = seedGitRepo(dir);
    git(dir, ["config", "core.autocrlf", "false"]);
    git(dir, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(dir, ".gitattributes"), "app.ts filter=tidy\n", "utf-8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "filter"]);

    // The filenames repeat a long flat stem (150 characters) to make the tree
    // large while each path stays below Windows MAX_PATH.
    for (let i = 0; i < 4500; i++) {
      const name = `module-${String(i).padStart(5, "0")}-${"x".repeat(150)}.ts`;
      writeFileSync(join(dir, name), "export const v = 1;\n", "utf-8");
    }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "bulk"]);

    writeFileSync(src, "export const answer = 42;\n", "utf-8");
    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();
    writeFileSync(src, "export const answer = 42;   \n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("no configured clean filter leaves the fingerprint untouched", () => {
    seedGitRepo(dir);
    const fp1 = workspaceSourceFingerprint(dir);
    // A .gitattributes naming a driver that is NOT configured is inert: git
    // stores the content verbatim.
    writeFileSync(join(dir, ".gitattributes"), "app.ts filter=absent\n", "utf-8");
    git(dir, ["add", "-A"]);
    const fp2 = workspaceSourceFingerprint(dir);
    expect(fp2).not.toBeNull();
    expect(fp2).not.toBe(fp1);
    expect(workspaceSourceFingerprint(dir)).toBe(fp2);
  });

  // #646 - reproduction. Unlike .aidlc-engine/sensors, `aidlc`/`.aidlc` are
  // anchored at the top level of the dir that CARRIES the workspace shell:
  // they never legitimately nest inside application source. Applying the
  // any-depth glob to them as well silently drops REAL application source that
  // happens to live under a directory coincidentally named `aidlc` (e.g. a
  // feature module named after the methodology itself) - a source-freshness
  // bypass, since an edit under that path would never invalidate a stale
  // receipt. Occurrences at the shell-carrying dir's own top level still exclude
  // correctly (they ARE the framework's own shell there); the nested,
  // coincidentally-named case is not swallowed.
  test("excludes aidlc/.aidlc only where the workspace shell lives, never nested application source", () => {
    seedGitRepo(dir);
    const fp1 = workspaceSourceFingerprint(dir);

    // Top-level occurrences - genuinely the framework's own shell here - are
    // still excluded. `.aidlc/worktrees/` is where Bolt worktrees live
    // (worktreePath), covered by the `.aidlc/` entry.
    mkdirSync(join(dir, "aidlc"), { recursive: true });
    writeFileSync(join(dir, "aidlc", "x.md"), "record\n", "utf-8");
    mkdirSync(join(dir, ".aidlc", "worktrees"), { recursive: true });
    writeFileSync(join(dir, ".aidlc", "worktrees", "x.md"), "shell\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "commit root framework shell"]);
    const rootHead = spawnSync(
      "git",
      ["-C", dir, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const rootLive = workspaceSourceListing(dir);
    const rootCommitted = gitCommitSourceListing(dir, rootHead, true);
    for (const path of [
      "\0aidlc/x.md",
      "\0.aidlc/worktrees/x.md",
    ]) {
      expect(rootLive?.has(path)).toBe(false);
      expect(rootCommitted?.has(path)).toBe(false);
    }

    // REAL application source nested under a directory coincidentally named
    // `aidlc` (not the shell's own top level) DOES change the fingerprint.
    mkdirSync(join(dir, "src", "aidlc"), { recursive: true });
    writeFileSync(join(dir, "src", "aidlc", "parser.ts"), "export function parse() {}\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  // #646 - the pathspecs are directory-anchored (trailing slash). A
  // plain pathspec also matches a FILE of that name, so a root file named
  // `aidlc` - a plausible CLI wrapper - was being dropped from the walk with
  // no framework reason at all.
  test("a root FILE named aidlc is application source; only the directory is the shell", () => {
    seedGitRepo(dir);
    const fp1 = workspaceSourceFingerprint(dir);

    writeFileSync(join(dir, "aidlc"), "#!/bin/sh\nexec bun ./cli.ts \"$@\"\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  test("a root FILE named aidlc is also source without Git", () => {
    const baseline = workspaceSourceFingerprint(dir);
    writeFileSync(join(dir, "aidlc"), "#!/bin/sh\nexec bun ./cli.ts \"$@\"\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });

  test("snapshot shaping preserves regular files that share boundary names", () => {
    seedGitRepo(dir);
    for (const name of ["aidlc", "dist", "node_modules"]) {
      writeFileSync(join(dir, name), `regular source file ${name}\n`);
    }
    const indexFile = join(
      tmpdir(),
      `t304-boundary-file-index-${process.pid}-${Date.now()}`,
    );
    const env = { ...process.env, GIT_INDEX_FILE: indexFile };
    try {
      expect(
        spawnSync("git", ["-C", dir, "read-tree", "HEAD"], {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          env,
          encoding: "utf-8",
        }).status,
      ).toBe(0);
      expect(
        spawnSync("git", ["-C", dir, "add", "-A"], {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          env,
          encoding: "utf-8",
        }).status,
      ).toBe(0);
      expect(shapeSourceSnapshotIndex(dir, indexFile, true)).not.toBeNull();
      const tree = spawnSync("git", ["-C", dir, "write-tree"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
        encoding: "utf-8",
      }).stdout.trim();
      const files = spawnSync(
        "git",
        ["-C", dir, "ls-tree", "-r", "--name-only", tree],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).stdout;
      for (const name of ["aidlc", "dist", "node_modules"]) {
        expect(files).toContain(name);
      }
    } finally {
      rmSync(indexFile, { force: true });
    }
  });

  // #646 - the exclusion was applied relative to EVERY fingerprinted
  // repo dir, so for a recorded sibling repo it stripped `repo-a/aidlc/**`.
  // But the record tree is the SIBLING `<workspace>/aidlc/` (repoDir /
  // resolveConstructionRepo) and Bolt worktrees are `<workspace>/.aidlc/
  // worktrees/` (worktreePath) - neither ever legitimately lives inside a
  // repo, where a directory of that name is application source. Reproduced:
  // the fingerprint was byte-identical after writing repo-a/aidlc/*.
  test("a directory named aidlc inside a REGISTERED sibling repo is application source", () => {
    const repoA = join(dir, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    registerRepos(dir, ["repo-a"]);

    const fp1 = workspaceSourceFingerprint(dir);
    expect(fp1).not.toBeNull();

    mkdirSync(join(repoA, "aidlc"), { recursive: true });
    writeFileSync(join(repoA, "aidlc", "application.ts"), "export const real = 1;\n", "utf-8");
    const fp2 = workspaceSourceFingerprint(dir);
    expect(fp2).not.toBe(fp1);

    // Same for `.aidlc` one level in, and a control that ordinary source
    // still moves the hash (so the assertion above is not vacuous).
    mkdirSync(join(repoA, ".aidlc"), { recursive: true });
    writeFileSync(join(repoA, ".aidlc", "config.ts"), "export const cfg = 1;\n", "utf-8");
    const fp3 = workspaceSourceFingerprint(dir);
    expect(fp3).not.toBe(fp2);
    git(repoA, ["add", "-A"]);
    git(repoA, ["commit", "-qm", "commit sibling aidlc application source"]);
    const siblingHead = spawnSync(
      "git",
      ["-C", repoA, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const siblingLive = workspaceSourceListing(dir);
    const siblingCommitted = gitCommitSourceListing(
      repoA,
      siblingHead,
      false,
    );
    expect(
      siblingLive?.has("repo-a\0aidlc/application.ts"),
    ).toBe(true);
    expect(
      siblingLive?.has("repo-a\0.aidlc/config.ts"),
    ).toBe(true);
    expect(siblingCommitted?.has("\0aidlc/application.ts")).toBe(true);
    expect(siblingCommitted?.has("\0.aidlc/config.ts")).toBe(true);

    writeFileSync(join(repoA, "control.ts"), "export const control = 1;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp3);
  });

  // The same defect one level further down: the recursion fingerprinted each
  // submodule with the shell exclusion applied to the submodule's own root.
  test("a directory named aidlc inside an initialized submodule is that submodule's source", () => {
    const subDir = mkdtempSync(join(tmpdir(), "t314-fp-sub-"));
    try {
      git(subDir, ["init", "-q"]);
      git(subDir, ["config", "user.email", "t@test"]);
      git(subDir, ["config", "user.name", "t"]);
      writeFileSync(join(subDir, "lib.ts"), "export const v = 1;\n", "utf-8");
      git(subDir, ["add", "-A"]);
      git(subDir, ["commit", "-qm", "sub init"]);

      seedGitRepo(dir);
      git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subDir, "vendor/lib"]);
      git(dir, ["commit", "-qm", "add submodule"]);

      const fp1 = workspaceSourceFingerprint(dir);
      mkdirSync(join(dir, "vendor", "lib", "aidlc"), { recursive: true });
      writeFileSync(
        join(dir, "vendor", "lib", "aidlc", "application.ts"),
        "export const real = 1;\n",
        "utf-8",
      );
      expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The nested-source regression must hold in the multi-repo layout too, not
  // just the legacy single-repo one.
  test("nested source under a coincidentally-named dir holds in the multi-repo layout", () => {
    const repoA = join(dir, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    registerRepos(dir, ["repo-a"]);

    const fp1 = workspaceSourceFingerprint(dir);
    mkdirSync(join(repoA, "src", "aidlc"), { recursive: true });
    writeFileSync(join(repoA, "src", "aidlc", "engine.ts"), "export const e = 1;\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  // The depth-tolerant sensor-cache match is orthogonal to the shell split and
  // must survive it inside a registered repo, where no shell exclusion applies.
  test("a nested .aidlc-engine/sensors cache inside a registered sibling repo is still excluded", () => {
    const repoA = join(dir, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    registerRepos(dir, ["repo-a"]);

    const fp1 = workspaceSourceFingerprint(dir);
    const cache = join(
      repoA, "packages", "pkg", "aidlc", "spaces", "default", "intents", ".aidlc-engine/sensors",
    );
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "tsbuildinfo"), "cache\n", "utf-8");
    expect(workspaceSourceFingerprint(dir)).toBe(fp1);

    // ...while a `.aidlc-engine/sensors` directory that is NOT on the engine's cache
    // path stays real source inside a registered repo too - the sibling-repo
    // walk uses the same rule, so the leaf-name blind spot cannot survive here.
    mkdirSync(join(repoA, "src", ".aidlc-engine/sensors"), { recursive: true });
    writeFileSync(
      join(repoA, "src", ".aidlc-engine/sensors", "shipped.ts"),
      "export const rule = 1;\n",
      "utf-8",
    );
    expect(workspaceSourceFingerprint(dir)).not.toBe(fp1);
  });

  test("partial multi-repo layouts stay bindable and detect a missing repo appearing", () => {
    const repoA = join(dir, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    registerRepos(dir, ["repo-a", "repo-b"]);

    const partial = workspaceSourceFingerprint(dir);
    expect(partial).toMatch(/^[0-9a-f]{64}$/);

    const repoB = join(dir, "repo-b");
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(repoB, "app.ts"), "export const b = true;\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(partial);
  });

  test("registered repo subsets ignore unrelated sibling repos but bind workspace-roof source", () => {
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    seedGitRepo(repoA);
    seedGitRepo(repoB);
    registerRepos(dir, ["repo-a"]);
    const compose = join(dir, "docker-compose.yml");
    writeFileSync(compose, "services:\n  api:\n    image: one\n");
    const baseline = workspaceSourceFingerprint(dir);
    const repoBMetadata = `${dir}-repo-b-git-metadata`;
    try {
      renameSync(join(repoB, ".git"), repoBMetadata);
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);

      writeFileSync(join(repoB, "app.ts"), "export const unrelated = true;\n");
      expect(workspaceSourceFingerprint(dir)).toBe(baseline);
    } finally {
      if (existsSync(repoBMetadata)) {
        renameSync(repoBMetadata, join(repoB, ".git"));
      }
    }

    writeFileSync(compose, "services:\n  api:\n    image: two\n");
    expect(workspaceSourceFingerprint(dir)).not.toBe(baseline);
  });
});

describe("t314 receipt stamping + completion guard (cli)", () => {
  let proj: string;
  let src: string;

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    src = seedGitRepo(proj);
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
  });

  afterEach(() => cleanupTestProject(proj));

  test("review --verdict stamps Source Fingerprint for code-generation; approve passes while source matches", () => {
    recordReview(proj);
    expect(readAllAuditShards(proj)).toContain("**Source Fingerprint**: ");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("project source changed after");
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("no stamp for a reviewer-bearing record-artifact stage without workspace_requires", () => {
    recordReview(proj, "functional-design", REVIEWER);
    expect(readAllAuditShards(proj)).toContain("**Event**: REVIEW_COMPLETED");
    expect(readAllAuditShards(proj)).not.toContain("**Source Fingerprint**: ");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-review source edit refuses completion with the mismatch message", () => {
    recordReview(proj);
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("project source changed after");
    expect(r.out).toContain(REVIEWER);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  function ignoredCacheWrittenAfterReview(): void {
    writeFileSync(join(proj, ".gitignore"), ".hypothesis/\n", "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "the project ignores its test cache"]);
    appendAuditEntry(
      "WORKFLOW_STARTED",
      { Scope: "feature", ...sourceBaselineAuditFields(proj, "code-generation") },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    recordReview(proj);
    mkdirSync(join(proj, ".hypothesis", "constants"), { recursive: true });
    writeFileSync(join(proj, ".hypothesis", "constants", "26bfa77cc03df930"), "cache\n", "utf-8");
    writeFileSync(join(proj, ".hypothesis", "unicode_data.gz"), "gz\n", "utf-8");
  }

  test("a git-ignored test cache written during the stage is not source that moved", () => {
    ignoredCacheWrittenAfterReview();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("project source changed after");
    expect(r.out).not.toContain(".hypothesis");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a tracked edit beside an ignored cache still refuses, naming only the tracked path", () => {
    ignoredCacheWrittenAfterReview();
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("project source changed after");
    expect(r.out).toContain("app.ts");
    expect(r.out).not.toContain(".hypothesis");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an edit after the review in a worktree kept in a folder the project ignores still refuses, naming it", () => {
    writeFileSync(join(proj, ".gitignore"), ".worktrees/\n", "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "the project ignores its worktrees folder"]);
    git(proj, ["worktree", "add", "-q", "-b", "feature", join(proj, ".worktrees", "feature")]);
    appendAuditEntry(
      "WORKFLOW_STARTED",
      { Scope: "feature", ...sourceBaselineAuditFields(proj, "code-generation") },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    recordReview(proj);
    writeFileSync(join(proj, ".worktrees", "feature", "app.ts"), "export const answer = 7; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("project source changed after");
    expect(r.out).toContain(".worktrees/feature/app.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Under strict, the verdict leaves out the files the gate leaves out: what Git
  // ignores and HEAD does not track. A test command the reviewer runs writes
  // such files on every run, so counting them refused every review.
  function ignoreTestOutput(): void {
    writeFileSync(join(proj, ".gitignore"), TEST_OUTPUT_IGNORE, "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "the shop ignores its test output"]);
  }

  test("under strict, files Git ignores that a test run writes while the reviewer works do not refuse the verdict", () => {
    ignoreTestOutput();
    recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, true, () => testCommandRun(proj, 1));
    expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(1);
    testCommandRun(proj, 2);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("changed after");
    expect(r.out).not.toContain(".ci-runs");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, that verdict keeps the source the request bound, and an edit after it still refuses, naming only that file", () => {
    ignoreTestOutput();
    recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, true, () => testCommandRun(proj, 1));
    const requested = /\*\*Source Fingerprint\*\*: ([0-9a-f]{64})/.exec(reviewRows(proj, "REVIEW_REQUESTED")[0])?.[1];
    expect(requested).toBeDefined();
    const requestedListing = readWorkspaceSourceSnapshot(proj, "code-generation", requested as string);
    expect(requestedListing).not.toBeNull();
    expect([...(requestedListing as Map<string, string>).keys()].some((key) => key.includes(".ci-runs"))).toBe(false);
    const completed = reviewRows(proj, "REVIEW_COMPLETED")[0];
    expect(completed).toContain(`**Source Fingerprint**: ${requested}\n`);
    expect(completed).toContain(
      `**Source Listing**: ${writeBaselineSourceSnapshot(proj, "code-generation", requestedListing as Map<string, string>)}\n`,
    );
    testCommandRun(proj, 2);
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("What changed: app.ts;");
    expect(r.out).not.toContain(".ci-runs");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, a test run's output ignored only in .git/info/exclude does not refuse the verdict", () => {
    writeFileSync(join(proj, ".git", "info", "exclude"), TEST_OUTPUT_IGNORE, "utf-8");
    recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => testCommandRun(proj, 1));
    expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, an ignored run folder deleted while the reviewer works does not refuse the verdict", () => {
    ignoreTestOutput();
    testCommandRun(proj, 0);
    recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () =>
      rmSync(join(proj, ".ci-runs", "run-0"), { recursive: true, force: true }));
    expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Anything else that moved while the reviewer worked still refuses, in the
  // same words, beside the ignored output.
  const stillRefused: Array<[string, () => void, () => void]> = [
    ["a tracked file edited", ignoreTestOutput, () => writeFileSync(src, "export const answer = 7;\n", "utf-8")],
    ["a test run's output Git does not ignore", () => {}, () => {}],
    ["an ignored file HEAD tracks, rewritten", () => {
      ignoreTestOutput();
      mkdirSync(join(proj, ".coverage"), { recursive: true });
      writeFileSync(join(proj, ".coverage", "baseline.info"), "TN:baseline\n", "utf-8");
      git(proj, ["add", "-f", ".coverage/baseline.info"]);
      git(proj, ["commit", "-qm", "a tracked coverage baseline"]);
    }, () => writeFileSync(join(proj, ".coverage", "baseline.info"), "TN:rewritten\n", "utf-8")],
    ["an ignored folder registered as source in .aidlc-source-paths.json", () => {
      ignoreTestOutput();
      sourceRegistry(proj, { paths: [".ci-runs"] });
      git(proj, ["add", ".aidlc-source-paths.json"]);
      git(proj, ["commit", "-qm", "the run folder is source"]);
    }, () => {}],
    ["ignore lines written into .gitignore", () => {}, () => writeFileSync(join(proj, ".gitignore"), TEST_OUTPUT_IGNORE, "utf-8")],
    ["an AI-DLC file changed", () => {
      ignoreTestOutput();
      installedStageLevelBuild();
    }, () => writeFileSync(join(proj, ".agents", "skills", "aidlc", "SKILL.md"), "AI-DLC 2\n", "utf-8")],
    ["an edit in a worktree kept in a folder the project ignores", () => {
      writeFileSync(join(proj, ".gitignore"), `${TEST_OUTPUT_IGNORE}.worktrees/\n`, "utf-8");
      git(proj, ["add", ".gitignore"]);
      git(proj, ["commit", "-qm", "the shop ignores its test output and worktrees"]);
      git(proj, ["worktree", "add", "-q", "-b", "feature", join(proj, ".worktrees", "feature")]);
    }, () => writeFileSync(join(proj, ".worktrees", "feature", "app.ts"), "export const answer = 7;\n", "utf-8")],
  ];
  for (const [what, setup, whileReviewing] of stillRefused) {
    test(`under strict, ${what} while the reviewer works still refuses the verdict in the same words`, () => {
      setup();
      const refusal = verdictRefusal(() =>
        recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => {
          testCommandRun(proj, 1);
          whileReviewing();
        }));
      expect(refusal).toStartWith(`${SOURCE_MOVED_REFUSAL} --iteration 1 --project-dir `);
      expect(refusal).toEndWith("`.");
      expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  test("under strict, ignored output with Git not on the path at the verdict still refuses in the same words", () => {
    ignoreTestOutput();
    const noGitPath = mkdtempSync(join(tmpdir(), "t314-verdict-no-git-"));
    const priorPath = process.env.PATH;
    try {
      const refusal = verdictRefusal(() =>
        recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => {
          testCommandRun(proj, 1);
          process.env.PATH = noGitPath;
        }));
      expect(refusal).toStartWith(`${SOURCE_MOVED_REFUSAL} --iteration 1 --project-dir `);
    } finally {
      process.env.PATH = priorPath;
      rmSync(noGitPath, { recursive: true, force: true });
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, ignored output with the request's kept listing gone still refuses in the same words", () => {
    ignoreTestOutput();
    const refusal = verdictRefusal(() =>
      recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => {
        testCommandRun(proj, 1);
        const requested = /\*\*Source Fingerprint\*\*: ([0-9a-f]{64})/.exec(reviewRows(proj, "REVIEW_REQUESTED")[0])?.[1] ?? "";
        const kept = join(seededRecordDir(proj), ".aidlc-engine", "source-review", "code-generation", `workspace-${requested.slice(0, 12)}.tsv`);
        expect(existsSync(kept)).toBe(true);
        rmSync(kept);
      }));
    expect(refusal).toStartWith(`${SOURCE_MOVED_REFUSAL} --iteration 1 --project-dir `);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  for (const policy of ["relaxed", "off"]) {
    test(`under ${policy}, ignored output written while the reviewer works records as before, with no listing kept`, () => {
      setGuardPolicy(`${policy} (set by you)`);
      ignoreTestOutput();
      recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => testCommandRun(proj, 1));
      const requested = /\*\*Source Fingerprint\*\*: ([0-9a-f]{64})/.exec(reviewRows(proj, "REVIEW_REQUESTED")[0])?.[1];
      const completed = reviewRows(proj, "REVIEW_COMPLETED");
      expect(completed).toHaveLength(1);
      expect(completed[0]).toContain(`**Source Fingerprint**: ${requested}\n`);
      expect(completed[0]).not.toContain("**Source Listing**");
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  test("under relaxed, a post-review source edit is carried to the gate as the changed paths", () => {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m,
      "- **Guard Policy**: relaxed (set by you)",
    ));
    recordReview(proj);
    const fingerprint = /\*\*Source Fingerprint\*\*: ([0-9a-f]{64})/.exec(readAllAuditShards(proj))?.[1];
    expect(fingerprint).toBeDefined();
    expect(readWorkspaceSourceSnapshot(proj, "code-generation", fingerprint as string)).not.toBeNull();
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("app.ts changed after the Code Generation review; carrying on.");
    const row = readAllAuditShards(proj).split(/\n---\n/).find((block) => block.includes("**Event**: CHANGE_ACCEPTED"));
    expect(row).toContain("**Checkpoint**: review-receipt");
    expect(row).toContain("**Changed**: app.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // An AI-DLC update the person takes after the review rewrites AI-DLC's own
  // files (Codex's skill under .agents/skills/, Claude Code's .gitignore
  // block). None of them is the reviewed source, so the review still holds.
  // The build runs without Units, as the scopes that skip Units Generation do.
  function installedStageLevelBuild(): string {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \[ \] units-generation (.*) EXECUTE$/m,
      "- [S] units-generation $1 SKIP",
    ));
    mkdirSync(join(proj, ".agents", "skills", "aidlc"), { recursive: true });
    const skill = join(proj, ".agents", "skills", "aidlc", "SKILL.md");
    writeFileSync(skill, "AI-DLC 1\n", "utf-8");
    return skill;
  }

  function setGuardPolicy(line: string): void {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m,
      `- **Guard Policy**: ${line}`,
    ));
  }

  test("under strict, an AI-DLC update after the review does not make the review stale", () => {
    const skill = installedStageLevelBuild();
    recordReview(proj);
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("project source changed after");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy off or relaxed, an AI-DLC update after the review is not said as a change", () => {
    for (const policy of ["off (set by you)", "relaxed (set by you)"]) {
      cleanupTestProject(proj);
      proj = createTestProject();
      seedStateFile(proj, "state-mid-ideation.md");
      src = seedGitRepo(proj);
      guarded(proj, ["checkbox", "code-generation=in-progress"]);
      setGuardPolicy(policy);
      const skill = installedStageLevelBuild();
      recordReview(proj);
      writeFileSync(skill, "AI-DLC 2\n", "utf-8");
      const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
      expect(r.rc, r.out).toBe(0);
      expect(r.out).not.toContain("changed after the Code Generation review");
      expect(readAllAuditShards(proj)).not.toMatch(/\*\*Event\*\*: CHANGE_ACCEPTED\n(?:\*\*[^\n]*\n)*?\*\*Checkpoint\*\*: review-receipt/);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, the person's own edit beside an AI-DLC update still asks for a review, and undoing it is enough", () => {
    const skill = installedStageLevelBuild();
    const original = readFileSync(src, "utf-8");
    recordReview(proj);
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("project source changed after");
    writeFileSync(src, original, "utf-8");
    const retry = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(retry.out).not.toContain("project source changed after");
    expect(retry.rc, retry.out).toBe(0);
    expect(readFileSync(skill, "utf-8")).toBe("AI-DLC 2\n");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A review an earlier release recorded kept no listing: the source is
  // compared by fingerprint as it always was.
  test("a review recorded without its listing keeps the fingerprint compare", () => {
    const skill = installedStageLevelBuild();
    recordReview(proj);
    expect(readAllAuditShards(proj)).toMatch(/\*\*Event\*\*: REVIEW_COMPLETED\n(?:\*\*[^\n]*\n)*?\*\*Source Listing\*\*: sha256:[0-9a-f]{64}\n/);
    for (const name of readdirSync(seededAuditDir(proj)).filter((file) => file.endsWith(".md"))) {
      const shard = join(seededAuditDir(proj), name);
      writeFileSync(shard, readFileSync(shard, "utf-8").replace(/^\*\*Source Listing\*\*: .*\r?\n/gm, ""), "utf-8");
    }
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("project source changed after");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A team clone or another machine has the receipt but not the listing it
  // names (it is kept beside the engine's own files): fingerprints decide.
  test("a review whose listing is not on this machine keeps the fingerprint compare", () => {
    const skill = installedStageLevelBuild();
    recordReview(proj);
    const completion = readAllAuditShards(proj).split(/\n---\n/)
      .find((block) => block.includes("**Event**: REVIEW_COMPLETED"));
    const hash = /\*\*Source Listing\*\*: sha256:([0-9a-f]{64})/.exec(completion ?? "")?.[1];
    expect(hash, completion).toBeDefined();
    const kept = readdirSync(seededRecordDir(proj), { recursive: true, encoding: "utf-8" })
      .filter((path) => path.endsWith(`baseline-${(hash as string).slice(0, 12)}.tsv`));
    expect(kept.length).toBeGreaterThan(0);
    for (const path of kept) rmSync(join(seededRecordDir(proj), path));
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("project source changed after");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under relaxed, the person's own edit beside an AI-DLC update is the only file the line and the record name", () => {
    setGuardPolicy("relaxed (set by you)");
    const skill = installedStageLevelBuild();
    recordReview(proj);
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("\"app.ts changed after the Code Generation review; carrying on.\"");
    expect(r.out).not.toContain("SKILL.md");
    const row = readAllAuditShards(proj).split(/\n---\n/).find((block) =>
      block.includes("**Event**: CHANGE_ACCEPTED") && block.includes("**Checkpoint**: review-receipt"));
    expect(row).toContain("**Changed**: app.ts\n");
    expect(row).not.toContain("SKILL.md");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Under relaxed a change made while the reviewer worked is accepted with the
  // verdict, which binds the source the reviewer was asked to review: the
  // receipt keeps no listing of the changed source, so the gate still says it.
  test("under relaxed, an edit made while the reviewer worked is still said at the gate", () => {
    setGuardPolicy("relaxed (set by you)");
    installedStageLevelBuild();
    recordReview(proj, "code-generation", REVIEWER, undefined, "READY", undefined, false, () => {
      writeFileSync(src, "export const answer = 1337; // edited during the review\n", "utf-8");
    });
    const completion = readAllAuditShards(proj).split(/\n---\n/)
      .find((block) => block.includes("**Event**: REVIEW_COMPLETED"));
    expect(completion).not.toContain("**Source Listing**");
    const gate = guarded(proj, ["gate-start", "code-generation"]);
    expect(gate.rc, gate.out).toBe(0);
    expect(gate.out).toContain("app.ts changed after the Code Generation review; carrying on.");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #2244: when the approved plan uses stage-level artifacts the guard compares
  // the stage review's own listing, and a cache the registry's exclude list now
  // leaves out of the walk is nobody's change there too, so the exclude works at
  // once, as on the per-Unit path, even after the one recovery review.
  function skipUnitsGeneration(): void {
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        /^- \[ \] units-generation (.*) EXECUTE$/m,
        "- [S] units-generation $1 SKIP",
      ),
    );
  }

  test("with stage-level artifacts, the refusal names the cache, and excluding it completes with no further review", () => {
    skipUnitsGeneration();
    const cache = seedInTreeCache(proj);
    recordReview(proj);
    churnInTreeCache(cache);
    const stale = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(stale.rc).toBe(1);
    expect(stale.out).toContain("project source changed after");
    expect(stale.out).toContain("apps/web/.jest-cache/haste-map-abc");
    expect(stale.out).toContain(NOT_SOURCE);
    const requests = reviewRequestCount(proj);
    sourceRegistry(proj, { exclude: ["apps/web/.jest-cache"] });
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
    expect(reviewRequestCount(proj)).toBe(requests);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with stage-level artifacts, a cache that changes again after the one recovery review completes once it is excluded", () => {
    skipUnitsGeneration();
    const cache = seedInTreeCache(proj);
    recordReview(proj);
    churnInTreeCache(cache);
    expect(guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]).rc).toBe(1);
    recordReview(proj);
    writeFileSync(join(cache, "haste-map-abc"), "\u0000haste-v3", "utf-8");
    const spent = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(spent.rc).toBe(1);
    expect(spent.out).toContain("SOURCE_RECOVERY_SPENT");
    expect(spent.out).toContain("apps/web/.jest-cache/haste-map-abc");
    expect(spent.out).toContain(NOT_SOURCE);
    sourceRegistry(proj, { exclude: ["apps/web/.jest-cache"] });
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with stage-level artifacts, excluding a cache still leaves a real source change refused", () => {
    skipUnitsGeneration();
    const cache = seedInTreeCache(proj);
    recordReview(proj);
    churnInTreeCache(cache);
    writeFileSync(src, "export const answer = 1337; // edited after review\n", "utf-8");
    sourceRegistry(proj, { exclude: ["apps/web/.jest-cache"] });
    const stale = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(stale.rc).toBe(1);
    expect(stale.out).toContain("What changed: app.ts; a path that is not source");
    expect(stale.out).not.toContain("sync can change files");
    expect(stale.out).not.toContain(".jest-cache/");
    const home = createTestProject();
    try {
      const synced = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], syncedFolderEnv(proj, home));
      expect(synced.rc).toBe(1);
      expect(synced.out).toContain(`${SYNC_FOLDER_WORDS} Ask ${REVIEWER} to review the current source`);
    } finally {
      cleanupTestProject(home);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under relaxed, with stage-level artifacts, a cache excluded after the review is not said as a change", () => {
    setGuardPolicy("relaxed (set by you)");
    skipUnitsGeneration();
    const cache = seedInTreeCache(proj);
    recordReview(proj);
    churnInTreeCache(cache);
    sourceRegistry(proj, { exclude: ["apps/web/.jest-cache"] });
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("changed after the Code Generation review");
    expect(readAllAuditShards(proj)).not.toMatch(/\*\*Event\*\*: CHANGE_ACCEPTED\n(?:\*\*[^\n]*\n)*?\*\*Checkpoint\*\*: review-receipt/);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test.each([
    ["gate-start", false],
    ["gate-start", true],
    ["revise", false],
    ["revise", true],
    ["revalidate", false],
    ["revalidate", true],
  ] as const)(
    "%s rechecks reviewed source after sensors (source mutation: %s)",
    (action, mutate) => {
      // The approved plan uses stage-level construction artifacts.
      writeFileSync(
        seededStateFile(proj),
        readFileSync(seededStateFile(proj), "utf-8").replace(
          "- [ ] units-generation — EXECUTE",
          "- [S] units-generation — SKIP",
        ),
      );
      const config = join(proj, ".aidlc", "gate-source-test");
      const sensors = join(config, "sensors");
      const scripts = join(config, "scripts");
      mkdirSync(sensors, { recursive: true });
      mkdirSync(scripts, { recursive: true });
      const id = "source-mutation-test";
      writeFileSync(join(sensors, `aidlc-${id}.md`), [
        "---",
        `id: ${id}`,
        "kind: deterministic",
        `command: bun .claude/tools/aidlc-sensor-${id}.ts`,
        "default_severity: blocking",
        "fire_on: gate",
        "description: source revalidation test",
        "category: test",
        'matches: "**/code-generation-plan.md"',
        "timeout_seconds: 5",
        "---",
        "",
      ].join("\n"));
      writeFileSync(join(scripts, `aidlc-sensor-${id}.ts`), [
        'import { writeFileSync } from "node:fs";',
        ...(mutate
          ? [`writeFileSync(${JSON.stringify(src)}, "export const answer = 9001; // changed during sensor\\n");`]
          : []),
        'process.stdout.write(JSON.stringify({ pass: true, findings_count: 0 }) + "\\n");',
        "",
      ].join("\n"));
      const graph = join(config, "stage-graph.json");
      writeFileSync(graph, JSON.stringify([{
        ...resolveStage("code-generation"),
        sensors: [id],
        sensors_applicable: [{
          id,
          path: `.claude/sensors/aidlc-${id}.md`,
          fire_on: "gate",
          default_severity: "blocking",
          category: "test",
          matches: "**/code-generation-plan.md",
        }],
      }]));
      if (action === "revise") {
        const rejected = guarded(proj, [
          "reject", "code-generation", "--feedback", "Revise and review this stage again.",
        ]);
        expect(rejected.rc).toBe(0);
      }
      recordReview(
        proj, "code-generation", REVIEWER, undefined, "READY", undefined,
        action === "revalidate",
      );
      const before = workspaceSourceFingerprint(proj);
      const stateBefore = readFileSync(seededStateFile(proj), "utf-8");
      const result = guarded(
        proj,
        [action === "revise" ? "revise" : "gate-start", "code-generation"],
        {
          AIDLC_DISABLE_SENSORS: "0",
          AIDLC_SKIP_REVIEWER_GATE_GUARD: "0",
          AIDLC_SKIP_SOURCE_FRESHNESS: "0",
          AIDLC_STAGE_GRAPH: graph,
          AIDLC_SENSORS_DIR: sensors,
          AIDLC_SENSOR_SCRIPT_DIR: scripts,
        },
      );
      expect(readAllAuditShards(proj)).toContain("**Event**: SENSOR_PASSED");
      expect(workspaceSourceFingerprint(proj) !== before).toBe(mutate);
      const stateAfter = readFileSync(seededStateFile(proj), "utf-8");
      if (mutate) {
        expect(result.rc).not.toBe(0);
        expect(result.out).toContain("SOURCE_REVIEW_STALE");
        expect(stateAfter).toBe(stateBefore);
      } else {
        expect(result.rc).toBe(0);
        expect(stateAfter).toContain("- [?] code-generation");
      }
    },
    60_000,
  );

  // The router's preflight changes nothing and joins its command's one walk
  // (#4507); the next command reads the tree again. An enforcing admission
  // takes its own observation: the sensor cases above edit the source between
  // gate-start's two admissions and are refused.
  test("a preflight shares its routing command's source observation, and the next command reads fresh source", () => {
    // The fixture has no Units and recordReview writes stage-level artifacts.
    // Make that placement part of the approved plan, as on the sensor cases.
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        "- [ ] units-generation — EXECUTE",
        "- [S] units-generation — SKIP",
      ),
    );
    recordReview(proj);
    const stage = resolveStage("code-generation");
    if (!stage) throw new Error("code-generation stage missing");
    const state = readFileSync(seededStateFile(proj), "utf-8");
    const priorSkip = process.env.AIDLC_SKIP_SOURCE_FRESHNESS;
    process.env.AIDLC_SKIP_SOURCE_FRESHNESS = "0";
    try {
      withWorkspaceSourceStateCache(() => {
        const before = workspaceSourceFingerprint(proj);
        const options = { action: "complete", entrypoint: "approve" } as const;
        const admitted = guardPreflight(proj, state, stage, options);
        expect(admitted.executable, JSON.stringify(admitted)).toBe(true);
        writeFileSync(src, "export const answer = 9002; // between admissions\n");
        // The routing calculation still owns its earlier observation, and so
        // does its second preflight.
        expect(workspaceSourceFingerprint(proj)).toBe(before);
        expect(guardPreflight(proj, state, stage, options).executable).toBe(true);
      });
      const refused = withWorkspaceSourceStateCache(() => guardPreflight(proj, state, stage, {
        action: "complete",
        entrypoint: "approve",
      }));
      expect(refused.executable).toBe(false);
      if (refused.executable) throw new Error("expected stale source refusal");
      expect(refused.refusal.code).toBe("SOURCE_REVIEW_STALE");
    } finally {
      if (priorSkip === undefined) delete process.env.AIDLC_SKIP_SOURCE_FRESHNESS;
      else process.env.AIDLC_SKIP_SOURCE_FRESHNESS = priorSkip;
    }
  }, 60_000);

  test("source changed while review is pending cannot become the accepted request baseline", () => {
    const definition = resolveStage("code-generation");
    if (!definition?.review_artifact) {
      throw new Error("code-generation review artifact missing");
    }
    const artifactDir = join(
      seededRecordDir(proj),
      "construction",
      "unit-alpha",
      "code-generation",
    );
    mkdirSync(artifactDir, { recursive: true });
    const artifact = join(
      artifactDir,
      `${definition.review_artifact}.md`,
    );
    const artifactBase = "# code-generation-plan\n";
    writeFileSync(artifact, artifactBase, "utf-8");
    for (const name of [
      "unit-test-instructions.md",
      "code-summary.md",
      "traceability.json",
    ]) {
      const path = join(artifactDir, name);
      if (!existsSync(path)) writeFileSync(path, `${name}\n`, "utf-8");
    }
    const request = [
      LOG,
      "review",
      "--stage",
      "code-generation",
      "--reviewer",
      REVIEWER,
      "--iteration",
      "1",
      "--project-dir",
      proj,
    ];
    const originalSource = readFileSync(src, "utf-8");
    expect(spawnSync(BUN, request, { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" }).status).toBe(0);
    writeFileSync(src, "export const answer = 9001; // pending mutation\n", "utf-8");
    appendFileSync(
      artifact,
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nPending source mutation.\n`,
      "utf-8",
    );

    const completion = spawnSync(
      BUN,
      [...request, "--verdict", "READY"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(completion.status).not.toBe(0);
    expect(`${completion.stdout}${completion.stderr}`).toContain(
      "workspace source changed after REVIEW_REQUESTED",
    );
    writeFileSync(artifact, artifactBase, "utf-8");
    const retryWhileStale = spawnSync(
      BUN,
      [...request, "--retry-pending"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(retryWhileStale.status).not.toBe(0);
    expect(`${retryWhileStale.stdout}${retryWhileStale.stderr}`).toContain(
      "cannot rebaseline source changed while review was pending",
    );

    writeFileSync(src, originalSource, "utf-8");
    expect(
      spawnSync(BUN, [...request, "--retry-pending"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).status,
    ).toBe(0);
    appendFileSync(
      artifact,
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nFresh source.\n`,
      "utf-8",
    );
    expect(
      spawnSync(BUN, [...request, "--verdict", "READY"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).status,
    ).toBe(0);
  });

  test("a legacy workspace request upgrades once to request-time source binding", () => {
    const definition = resolveStage("code-generation");
    if (!definition?.review_artifact) {
      throw new Error("code-generation review artifact missing");
    }
    const artifactDir = join(
      seededRecordDir(proj),
      "construction",
      "unit-alpha",
      "code-generation",
    );
    mkdirSync(artifactDir, { recursive: true });
    for (const name of [
      "code-generation-plan.md",
      "unit-test-instructions.md",
      "code-summary.md",
      "traceability.json",
    ]) {
      writeFileSync(join(artifactDir, name), `${name}\n`, "utf-8");
    }
    const artifact = join(
      artifactDir,
      `${definition.review_artifact}.md`,
    );
    const fingerprint = reviewArtifactFingerprint(proj, definition);
    if (!fingerprint) throw new Error("legacy artifact fingerprint failed");
    appendAuditEntry(
      "REVIEW_REQUESTED",
      {
        Stage: "code-generation",
        Reviewer: REVIEWER,
        Iteration: "1",
        "Artifact Fingerprint": fingerprint,
      },
      proj,
    );
    const request = [
      LOG,
      "review",
      "--stage",
      "code-generation",
      "--reviewer",
      REVIEWER,
      "--iteration",
      "1",
      "--project-dir",
      proj,
    ];
    const upgrade = spawnSync(BUN, [...request, "--retry-pending"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(upgrade.status, `${upgrade.stdout}${upgrade.stderr}`).toBe(0);
    expect(upgrade.stdout).toContain('"upgrade":"legacy-request"');
    const audit = readAllAuditShards(proj);
    expect(audit).toContain("**Upgrade**: legacy-request");
    expect(audit).toContain("**Source Fingerprint**: ");

    appendFileSync(
      artifact,
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nUpgraded legacy request.\n`,
      "utf-8",
    );
    const completed = spawnSync(BUN, [...request, "--verdict", "READY"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(completed.status, `${completed.stdout}${completed.stderr}`).toBe(0);
  });

  test("source mismatch permits one real recovery review within the normal budget", () => {
    recordReview(proj);
    writeFileSync(src, "export const answer = 200; // stale within budget\n", "utf-8");
    const refused = guarded(proj, [
      "approve",
      "code-generation",
      "--user-input",
      "ship it",
    ]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("project source changed after");
    // That one recovery review is the agent's own step, naming the pass it takes.
    const ask = guardRecoveryAskFromRefusalText((JSON.parse(refused.out) as { error: string }).error);
    expect(ask?.agent_work, refused.out).toBe(true);
    expect(ask?.remedies.map((remedy) => remedy.op)).toEqual(["start-recovery-review"]);
    expect(ask?.remedies[0]?.action).toMatch(/`bun [^`]*aidlc-log(?:\.ts)? review --stage code-generation --reviewer [^`]* --iteration 2 /);

    recordReview(proj);
    const audit = readAllAuditShards(proj);
    expect(audit).toContain("**Recovery**: stale-receipt");
    expect(audit).toContain("**Iteration**: 2");
    expect(
      guarded(proj, ["approve", "code-generation", "--user-input", "ship it"])
        .rc,
    ).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("source mismatch permits one real recovery review after the normal budget is exhausted", () => {
    recordReview(proj, "code-generation", REVIEWER, undefined, "NOT-READY");
    writeFileSync(src, "export const answer = 201; // ordinary repair\n", "utf-8");
    recordReview(proj); // iteration 2: ordinary adversarial budget is now exhausted
    writeFileSync(src, "export const answer = 202; // stale after budget\n", "utf-8");
    const refused = guarded(proj, [
      "approve",
      "code-generation",
      "--user-input",
      "ship it",
    ]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("project source changed after");

    recordReview(proj);
    const audit = readAllAuditShards(proj);
    expect(audit).toContain("**Recovery**: stale-receipt");
    expect(audit).toContain("**Iteration**: 3");
    expect(
      guarded(proj, ["approve", "code-generation", "--user-input", "ship it"])
        .rc,
    ).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("AIDLC_SKIP_SOURCE_FRESHNESS=1 restores the legacy pass (off-switch)", () => {
    recordReview(proj);
    writeFileSync(src, "export const answer = 7;\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], {
      AIDLC_SKIP_SOURCE_FRESHNESS: "1",
    });
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a legacy receipt without the field keeps passing after a source edit (fail-open)", () => {
    recordReview(proj);
    expect(readAllAuditShards(proj)).toContain("**Source Fingerprint**: ");
    stripFingerprintFields(proj);
    writeFileSync(src, "export const answer = 8;\n", "utf-8");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a review recorded before files were excluded by name still counts after upgrading", () => {
    // Evidence from the earlier walk bound .DS_Store and the coverage database.
    // After the upgrade the walk leaves them out; nothing changed, so approval
    // must not stop on them or spend the stale-review recovery.
    const finder = "\u0000\u0000finder";
    const coverage = "SQLite format 3\u0000v1";
    writeFileSync(join(proj, ".DS_Store"), finder, "utf-8");
    writeFileSync(join(proj, ".coverage"), coverage, "utf-8");
    // The stage-entry baseline the earlier walk would have kept lists both.
    const blob = (body: string) => `100644 ${createHash("sha256").update(body).digest("hex")}`;
    const earlierBaseline = new Map(workspaceSourceListing(proj) ?? []);
    earlierBaseline.set("\u0000.DS_Store", blob(finder));
    earlierBaseline.set("\u0000.coverage", blob(coverage));
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        "Source Baseline": writeBaselineSourceSnapshot(proj, "code-generation", earlierBaseline),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    recordReview(proj);
    const today = workspaceSourceFingerprint(proj);
    expect(today).not.toBeNull();
    const earlier = _legacyWorkspaceSourceFingerprintForTests(today as string);
    expect(earlier).not.toBeNull();
    expect(earlier).not.toBe(today);
    const shard = seededAuditShard(proj);
    rewriteRecordedSourceBinding(proj, earlier as string);
    writeFileSync(
      shard,
      readFileSync(shard, "utf-8")
        .replace(/^\*\*Source Fingerprint\*\*: .*$/gm, `**Source Fingerprint**: ${earlier}`)
        .replace(/^\*\*Request Source Fingerprint\*\*: .*$/gm, `**Request Source Fingerprint**: ${earlier}`),
      "utf-8",
    );
    const approved = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(approved.out).not.toContain("project source changed after");
    expect(approved.rc, approved.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("earlier-walk review evidence still refuses a real source change after upgrading", () => {
    writeFileSync(join(proj, ".DS_Store"), "\u0000\u0000finder", "utf-8");
    recordReview(proj);
    const earlier = _legacyWorkspaceSourceFingerprintForTests(workspaceSourceFingerprint(proj) as string);
    expect(earlier).not.toBeNull();
    const shard = seededAuditShard(proj);
    rewriteRecordedSourceBinding(proj, earlier as string);
    writeFileSync(
      shard,
      readFileSync(shard, "utf-8")
        .replace(/^\*\*Source Fingerprint\*\*: .*$/gm, `**Source Fingerprint**: ${earlier}`)
        .replace(/^\*\*Request Source Fingerprint\*\*: .*$/gm, `**Request Source Fingerprint**: ${earlier}`),
      "utf-8",
    );
    writeFileSync(src, "export const answer = 7; // edited after review\n", "utf-8");
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("project source changed after");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a newly stamped unbindable receipt remains fail-closed while Git is still unavailable", () => {
    recordReview(proj);
    const shard = seededAuditShard(proj);
    rewriteRecordedSourceBinding(proj, "unbindable");
    writeFileSync(
      shard,
      readFileSync(shard, "utf-8")
        .replace(
          /^\*\*Source Fingerprint\*\*: .*$/gm,
          "**Source Fingerprint**: unbindable",
        )
        .replace(
          /^\*\*Request Source Fingerprint\*\*: .*$/gm,
          "**Request Source Fingerprint**: unbindable",
        ),
      "utf-8",
    );
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).not.toBe(0);
    const FRESH = `, then record a fresh review by ${REVIEWER}.`;
    const SAID = "the reviewed source boundary could not be fingerprinted, so this is not evidence that application source changed. ";
    const BY_HAND = `${SAID}Repair .aidlc-source-paths.json or the workspace source boundary${FRESH}`;
    // The project can be read again, so no path stands in the way: the fresh review is what is left.
    expect(r.out).toContain(BY_HAND);
    const approve = (env: Record<string, string>): string =>
      guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], env).out;
    expect(approve({ AIDLC_UNATTENDED: "1" })).toContain(BY_HAND);
    // It cannot be read now either.
    mkdirSync(join(proj, "data", "cache"), { recursive: true });
    const unread = { AIDLC_TEST_SOURCE_MAX_DIRECTORIES: "1" };
    expect(approve(unread)).toContain(`${SAID}Repair the path doctor names, or leave it out if the person says it is not their code${FRESH}`);
    // Nobody to say so: the run stops there, with nothing left for it to do and no list written.
    const nobody = approve({ ...unread, AIDLC_UNATTENDED: "1" });
    expect(nobody).toContain(`Refusing to complete \\"code-generation\\": ${SAID}Only the person can say whether the path that stops it (doctor names it) ` +
      "is not their code, and nobody attends this run: stop here and name the path in your report.");
    expect(nobody).not.toContain(FRESH);
    expect(nobody).not.toContain(".aidlc-source-paths.json");
    expect(existsSync(join(proj, ".aidlc-source-paths.json"))).toBe(false);
    expect(r.out).not.toContain("project source changed after");
    expect(r.out).not.toContain("revert the source change");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a sound review and a project that cannot be read now: they are sent to doctor, and a run nobody attends stops there", () => {
    recordReview(proj);
    mkdirSync(join(proj, "data", "cache"), { recursive: true });
    const approve = (env: Record<string, string>): string =>
      guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], { AIDLC_TEST_SOURCE_MAX_DIRECTORIES: "1", ...env }).out;
    const SAID = `the project source could not be read on this machine to check it against the review by ${REVIEWER}; nothing is known to have changed. `;
    expect(approve({})).toMatch(new RegExp(`${SAID.replace(".", "\\.")}Run .{1,20} --doctor.{1,3}, which names the path that could not be read, fix that path, then try again\\.`));
    const nobody = approve({ AIDLC_UNATTENDED: "1" });
    expect(nobody).toContain(`${SAID}Only the person can say whether the path that stops it (doctor names it) is not their code, and nobody attends this run: ` +
      "stop here and name the path in your report.");
    expect(nobody).not.toContain("fix that path");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a true advance replay stays idempotent even if source later changes", () => {
    recordReview(proj);
    expect(guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]).rc).toBe(0);
    writeFileSync(src, "export const answer = 99; // after completed transition\n", "utf-8");
    const replay = guarded(proj, ["advance", "code-generation"]);
    expect(replay.rc).toBe(0);
    expect(replay.out).toContain('"replay":true');
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  for (const route of ["advance", "finalize", "complete-workflow"] as const) {
    test(`an already-completed stage without receipts recovers through ${route}`, () => {
      expect(guarded(proj, ["checkbox", "code-generation=completed"]).rc).toBe(0);
      const recovery = guarded(proj, [route, "code-generation"]);
      expect(recovery.out).not.toContain("has not reviewed the current output");
      expect(recovery.rc).toBe(0);
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

    test(`a partial approval crash window still rechecks source freshness through ${route}`, () => {
      recordReview(proj);
      expect(guarded(proj, ["checkbox", "code-generation=completed"]).rc).toBe(0);
      writeFileSync(src, `export const answer = 100; // ${route} after partial approval\n`, "utf-8");
      const recovery = guarded(proj, [route, "code-generation"]);
      expect(recovery.rc).not.toBe(0);
      expect(recovery.out).toContain("project source changed after");
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

    test(`an artifact change cannot hide stale source during completed-stage recovery through ${route}`, () => {
      recordReview(proj);
      expect(guarded(proj, ["checkbox", "code-generation=completed"]).rc).toBe(0);

      // Change the declared-artifact manifest as well as application source.
      // Recovery skips artifact receipt existence/cardinality for an already
      // [x] stage, but the valid recorded source binding must still be checked.
      const artifactDir = join(
        seededRecordDir(proj),
        "construction",
        "late-unit",
        "code-generation",
      );
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(join(artifactDir, "code-generation-plan.md"), "# changed after review\n", "utf-8");
      writeFileSync(join(artifactDir, "code-summary.md"), "# changed after review\n", "utf-8");
      writeFileSync(src, `export const answer = 101; // ${route} source + artifact change\n`, "utf-8");

      const recovery = guarded(proj, [route, "code-generation"]);
      expect(recovery.rc).not.toBe(0);
      expect(recovery.out).toContain("project source changed after");
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  for (const artifactBinding of ["missing", "malformed"] as const) {
    test(`completed-stage recovery does not trust Source Fingerprint when Artifact Fingerprint is ${artifactBinding}`, () => {
      recordReview(proj);
      const shard = seededAuditShard(proj);
      const audit = readFileSync(shard, "utf-8");
      expect(audit).toContain("**Source Fingerprint**: ");
      const altered =
        artifactBinding === "missing"
          ? audit.replace(/^\*\*Artifact Fingerprint\*\*: .*\r?\n/gm, "")
          : audit.replace(
              /^\*\*Artifact Fingerprint\*\*: .*$/gm,
              "**Artifact Fingerprint**: sha256:not-a-valid-digest",
            );
      writeFileSync(shard, altered, "utf-8");

      expect(guarded(proj, ["checkbox", "code-generation=completed"]).rc).toBe(0);
      writeFileSync(src, `export const answer = 102; // ${artifactBinding} artifact binding\n`, "utf-8");
      const recovery = guarded(proj, ["advance", "code-generation"]);
      expect(recovery.out).not.toContain("project source changed after");
      expect(recovery.rc).toBe(0);
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }
});

describe("t304 non-Git and unavailable-Git completion paths", () => {
  let proj: string;
  let src: string;

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    src = join(proj, "app.ts");
    writeFileSync(src, "export const answer = 42;\n");
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
  });

  afterEach(() => cleanupTestProject(proj));

  test("non-Git review receipt completes normally while source is unchanged", () => {
    recordReview(proj);
    const fingerprint = readAllAuditShards(proj).match(
      /\*\*Source Fingerprint\*\*: ([0-9a-f]{64})/,
    )?.[1];
    expect(fingerprint).toBeDefined();

    const approved = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(approved.rc, approved.out).toBe(0);
  });

  test("non-Git source edits invalidate the receipt and a fresh review restores completion", () => {
    recordReview(proj);
    writeFileSync(src, "export const answer = 43;\n");
    const stale = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain("project source changed after");

    recordReview(proj);
    const recovered = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(recovered.rc, recovered.out).toBe(0);
  });

  test("registered non-Git binary source invalidates completion after review", () => {
    writeFileSync(
      join(proj, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/module.wasm"] })}\n`,
    );
    mkdirSync(join(proj, "dist"), { recursive: true });
    const module = join(proj, "dist", "module.wasm");
    writeFileSync(module, Buffer.from([0, 1, 2, 3]));
    recordReview(proj);

    writeFileSync(module, Buffer.from([0, 1, 2, 4]));
    const stale = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain("project source changed after");
  });

  test("registered source through a generated-output symlink reviews normally and invalidates on change", () => {
    const sourceTarget = mkdtempSync(join(tmpdir(), "t304-linked-review-source-"));
    try {
      writeFileSync(
        join(proj, ".aidlc-source-paths.json"),
        `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
      );
      writeFileSync(join(sourceTarget, "worker.js"), "export const worker = 1;\n");
      symlinkSync(sourceTarget, join(proj, "dist"), "dir");
      recordReview(proj);
      expect(readAllAuditShards(proj)).toMatch(
        /\*\*Source Fingerprint\*\*: [0-9a-f]{64}/,
      );

      writeFileSync(join(sourceTarget, "worker.js"), "export const worker = 2;\n");
      const stale = guarded(
        proj,
        ["approve", "code-generation", "--user-input", "ship it"],
      );
      expect(stale.rc).not.toBe(0);
      expect(stale.out).toContain("project source changed after");
    } finally {
      rmSync(sourceTarget, { recursive: true, force: true });
    }
  });

  test("a receipt stamped with Git remains valid after repository metadata becomes unavailable", () => {
    seedGitRepo(proj);
    const gitMetadata = `${proj}-git-metadata`;
    try {
      recordReview(proj);
      renameSync(join(proj, ".git"), gitMetadata);
      const approved = guarded(
        proj,
        ["approve", "code-generation", "--user-input", "ship it"],
      );
      expect(approved.rc, approved.out).toBe(0);
    } finally {
      if (existsSync(gitMetadata)) {
        renameSync(gitMetadata, join(proj, ".git"));
      }
    }
  });

  test("Git becoming available after a non-Git recovery review does not spend a second recovery", () => {
    recordReview(proj);
    writeFileSync(src, "export const answer = 43;\n");
    const stale = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain("project source changed after");

    recordReview(proj);
    git(proj, ["init", "-q"]);
    git(proj, ["config", "user.email", "t@test"]);
    git(proj, ["config", "user.name", "t"]);
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "Git became available"]);

    const approved = guarded(
      proj,
      ["approve", "code-generation", "--user-input", "ship it"],
    );
    expect(approved.rc, approved.out).toBe(0);
  });
});

// Per-unit attribution composes two boundaries. The newest global fingerprint
// proves no source changed after the last terminal review. Unit snapshots bind
// manifest bytes plus exact/directory claims and are checked newest-first, so a
// newer fresh claimant may intentionally own an overlapping shared path. The
// stage-entry baseline then rejects every changed path outside the fresh claim
// union. The cases below pin legitimate sequential/rework/shared integration,
// owner-specific stale invalidation, and fail-closed unclaimed additions.
describe("t314 multi-unit source attribution", () => {
  let proj: string;

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    seedGitRepo(proj);
    seedTwoUnitDag(proj);
    guarded(proj, ["checkbox", "units-generation=completed"]);
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
  });

  afterEach(() => cleanupTestProject(proj));

  test("sequential per-unit review (alpha then beta, nothing edited after beta) must not refuse", () => {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha");

    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta");

    // Nothing edited after beta's review - both units are reviewed against
    // exactly the tree state that exists at approve time. This must pass.
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("source-fingerprint mismatch");
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, each Unit's review records over the files Git ignores that its test run writes, and the stage completes", () => {
    writeFileSync(join(proj, ".gitignore"), TEST_OUTPUT_IGNORE, "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "the shop ignores its test output"]);
    restartBaseline(proj);
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }], true, () => testCommandRun(proj, 1));
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }], true, () => testCommandRun(proj, 2));
    testCommandRun(proj, 3);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain(".ci-runs");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, a Unit claiming the folder its ignored test output lands in is refused by its manifest, as before", () => {
    writeFileSync(join(proj, ".gitignore"), TEST_OUTPUT_IGNORE, "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "the shop ignores its test output"]);
    restartBaseline(proj);
    mkdirSync(join(proj, "web"), { recursive: true });
    writeFileSync(join(proj, "web", "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    const refused = (() => {
      try {
        recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "web/" }], false, () => testCommandRun(join(proj, "web"), 1));
      } catch (error) {
        return (error as Error).message;
      }
      return "recorded";
    })();
    expect(refused).toContain('contains ignored application source \\"web/.ci-runs/run-1/result.xml\\"');
    expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The source changed after the last Unit's review: the one recovery review
  // the agent is handed is that Unit's own, and taking it lets the approval
  // land.
  function reviewBothUnits(): void {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
  }
  const askOf = (out: string) => guardRecoveryAskFromRefusalText((JSON.parse(out) as { error: string }).error);

  test("the source changed after a Unit's review hands the agent that Unit's one recovery review", () => {
    reviewBothUnits();
    writeFileSync(join(proj, "beta.ts"), "export const beta = 3; // after its review\n", "utf-8");
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("project source changed after");
    const ask = askOf(refused.out);
    expect(ask?.agent_work, refused.out).toBe(true);
    expect(ask?.remedies.map((remedy) => remedy.op)).toEqual(["start-recovery-review"]);
    expect(ask?.remedies[0]?.action).toMatch(
      /`bun [^`]*aidlc-log(?:\.ts)? review --stage code-generation --reviewer [^`]* --unit beta --iteration 2 /,
    );
    // The step it names: beta's next pass, admitted as the one recovery review.
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    expect(readAllAuditShards(proj)).toContain("**Recovery**: stale-receipt");
    const approved = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(approved.rc, approved.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Named as stale source, the edit's one recovery review would go without the
  // claim, and the claim would then have no review left to ride on.
  test("under strict, an edit no Unit claims after the last review is named first, and the one recovery review that claims it completes the stage", () => {
    reviewBothUnits();
    writeFileSync(join(proj, "notes.ts"), "export const note = 'nobody claimed me';\n", "utf-8");
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("no Unit's review covers (notes.ts)");
    expect(refused.out).not.toContain("project source changed after");
    // The way it names: beta lists the path and is reviewed once more, admitted
    // as the one recovery review.
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }, { path: "notes.ts" }]);
    expect(readAllAuditShards(proj)).toContain("**Recovery**: stale-receipt");
    const approved = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(approved.rc, approved.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // With a reviewed Unit's own file edited too, each Unit's review once more
  // carries its own part and nothing is left for a Request Changes.
  test("under strict, an unclaimed edit beside a reviewed Unit's own edit completes once each Unit is reviewed once more", () => {
    reviewBothUnits();
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 9; // after its review\n", "utf-8");
    writeFileSync(join(proj, "notes.ts"), "export const note = 'nobody claimed me';\n", "utf-8");
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("no Unit's review covers (notes.ts)");
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }, { path: "notes.ts" }]);
    const alphaOwed = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(alphaOwed.rc).not.toBe(0);
    expect(alphaOwed.out).toContain("Changed after review: alpha");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    const approved = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(approved.rc, approved.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Units built one at a time: an AI-DLC update after the last Unit's review
  // moves only AI-DLC's own files, under every Guard Policy.
  test("an AI-DLC update after the last Unit's review does not stop the stage completing", () => {
    for (const policy of ["strict", "off (set by you)"]) {
      if (policy !== "strict") {
        const statePath = seededStateFile(proj);
        writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
          /^- \*\*Change Control\*\*: .*$/m,
          `- **Guard Policy**: ${policy}`,
        ));
      }
      const skill = join(proj, ".agents", "skills", "aidlc", "SKILL.md");
      mkdirSync(join(proj, ".agents", "skills", "aidlc"), { recursive: true });
      writeFileSync(skill, "AI-DLC 1\n", "utf-8");
      writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
      recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
      writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
      recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
      writeFileSync(skill, "AI-DLC 2\n", "utf-8");
      const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
      expect(r.out).not.toContain("project source changed after");
      expect(r.out).not.toContain("SKILL.md changed after");
      expect(r.rc, r.out).toBe(0);
      if (policy === "strict") {
        cleanupTestProject(proj);
        proj = createTestProject();
        seedStateFile(proj, "state-mid-ideation.md");
        seedGitRepo(proj);
        seedTwoUnitDag(proj);
        guarded(proj, ["checkbox", "code-generation=in-progress"]);
        restartBaseline(proj);
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #646 - the protocol's own rework loop. stage-protocol-reviewer.md section 12a
  // requires recording a NOT-READY receipt, re-invoking the lead to fix the
  // artifact IN PLACE, then re-reviewing. Fixing in place is an `M` transition
  // between the two receipts, which an additions-only rule refuses - even though
  // the newest fingerprint EQUALS the current tree, i.e. the reviewer inspected
  // exactly the source being completed. Nothing here is tampered; refusing this
  // refuses the documented repair loop.
  test("the stage-protocol §12a rework loop (NOT-READY, fix in place, re-review) must not refuse", () => {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code v1"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "NOT-READY");

    // §12a step 3: the lead addresses the findings and updates the artifact.
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1; // finding addressed\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha v2 addresses review findings"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha");

    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta");

    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("source-fingerprint mismatch");
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #646 - the second `M`-shaped legitimate transition: a unit that
  // wires itself into a file an earlier unit already created. Ordinary
  // integration, not tampering - beta's own reviewer saw the wiring.
  test("a second unit modifying a pre-existing shared file must not refuse", () => {
    writeFileSync(join(proj, "index.ts"), "export const wired: string[] = [];\n", "utf-8");
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code + index"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha");

    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    writeFileSync(join(proj, "index.ts"), "export const wired = ['alpha', 'beta'];\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code + wire into index"]);
    recordReview(proj, "code-generation", REVIEWER, "beta");

    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("source-fingerprint mismatch");
    expect(r.rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Alpha's manifest/snapshot owns alpha.ts. A later beta review refreshes the
  // global outer binding but cannot shield alpha.ts because beta does not claim
  // it, so alpha alone is invalidated.
  test("a unit edited after its own review, then masked by a later unit's review, is refused", () => {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code v1"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { path: "alpha.ts" },
    ]);

    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 999; // no re-review\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha edited, no re-review"]);

    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [
      { path: "beta.ts" },
    ]);

    const gate = guarded(
      proj,
      ["gate-start", "code-generation"],
      { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" },
    );
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Under relaxed a Unit whose manifest grew after its review keeps the review;
  // the record names the path the Unit claims since.
  test("under relaxed, a Unit whose list of files grew after its review names the added path", () => {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m,
      "- **Guard Policy**: relaxed (set by you)",
    ));
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);

    writeFileSync(join(proj, "alpha-extra.ts"), "export const extra = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha claims another file"]);
    const manifest = join(seededRecordDir(proj), "construction", "alpha", "code-generation", "source-manifest.json");
    writeFileSync(
      manifest,
      `${JSON.stringify({ stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "alpha.ts" }, { path: "alpha-extra.ts" }] }, null, 2)}\n`,
      "utf-8",
    );

    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("The alpha Unit's list of files changed after it was reviewed; carrying on.");
    const row = readAllAuditShards(proj).split(/\n---\n/).find((block) =>
      block.includes("**Event**: CHANGE_ACCEPTED") && block.includes("**Unit**: alpha"));
    expect(row).toContain("**Changed**: alpha-extra.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A manifest rewritten with the same paths after its review changes no file:
  // the row says so instead of carrying an empty list.
  test("under relaxed, a manifest-only rewrite after the review is the no-paths case, not a blank list", () => {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m,
      "- **Guard Policy**: relaxed (set by you)",
    ));
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);

    const manifest = join(seededRecordDir(proj), "construction", "alpha", "code-generation", "source-manifest.json");
    writeFileSync(manifest, `${readFileSync(manifest, "utf-8")}\n`, "utf-8");

    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("The alpha Unit's list of files changed after it was reviewed; carrying on.");
    const row = readAllAuditShards(proj).split(/\n---\n/).find((block) =>
      block.includes("**Event**: CHANGE_ACCEPTED") && block.includes("**Unit**: alpha"));
    expect(row).toContain("**Changed**: (paths unavailable)");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Re-reviewing alpha refreshes the global outer binding, but beta's own
  // snapshot still detects the unreviewed beta.ts edit and invalidates beta.
  test("re-reviewing an earlier unit refuses a later unit's stale receipt", () => {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { path: "alpha.ts" },
    ]);

    writeFileSync(join(proj, "beta.ts"), "export const beta = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [
      { path: "beta.ts" },
    ]);

    writeFileSync(join(proj, "beta.ts"), "export const beta = 999; // no re-review\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta edited"]);

    // Re-review alpha (not beta) - alpha's own content is unchanged, but the
    // tree now includes beta's unreviewed edit.
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { path: "alpha.ts" },
    ]);

    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("Changed after review: beta");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The stage-entry baseline sees unreviewed.ts, while neither fresh Unit
  // manifest claims it. A newer beta review cannot launder an unclaimed path.
  test("an addition nobody reviewed is refused as unclaimed", () => {
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "alpha code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { path: "alpha.ts" },
    ]);

    writeFileSync(join(proj, "unreviewed.ts"), "export const extra = () => process.env;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "addition no reviewer was shown"]);

    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "beta code"]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [
      { path: "beta.ts" },
    ]);

    const gate = guarded(
      proj,
      ["gate-start", "code-generation"],
      { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" },
    );
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("no Unit's review covers");
    expect(r.out).toContain("unreviewed.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #2244: a build or test run rewrites output the project's .gitignore keeps
  // out of Git (a tsc outDir, a test runner's run record). No Unit can claim
  // those paths (the manifest refuses ignored paths as review evidence), so
  // they are not unclaimed changes either.
  test("ignored output rewritten during the stage is not counted as unclaimed", () => {
    writeFileSync(join(proj, ".gitignore"), "/.build/\n/.artifacts/\n", "utf-8");
    git(proj, ["add", ".gitignore"]);
    git(proj, ["commit", "-qm", "ignore build output"]);
    mkdirSync(join(proj, ".build", "scripts", "ci"), { recursive: true });
    writeFileSync(join(proj, ".build", "scripts", "ci", "bundle.js"), "bundle(1);\n", "utf-8");
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "unit code"]);
    writeFileSync(join(proj, ".build", "scripts", "ci", "bundle.js"), "bundle(2);\n", "utf-8");
    writeFileSync(join(proj, ".build", "scripts", "ci", "bundle.js.map"), "{}\n", "utf-8");
    mkdirSync(join(proj, ".artifacts", "run", "browser"), { recursive: true });
    writeFileSync(join(proj, ".artifacts", "run", "browser", ".last-run.json"), "{\"status\":\"passed\"}\n", "utf-8");
    expect(() =>
      recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
        { path: "alpha.ts" },
        { path: ".build/scripts/ci/bundle.js" },
      ])
    ).toThrow("is ignored by Git and cannot be source-review evidence");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);

    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("no Unit's review covers");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // An ignored path a Unit could claim is still counted: a file HEAD tracks
  // despite the ignore rule, and a path registered in .aidlc-source-paths.json.
  test("an ignored path a Unit could claim is still refused as unclaimed", () => {
    writeFileSync(join(proj, ".gitignore"), "/.build/\n/generated/\n", "utf-8");
    writeFileSync(
      join(proj, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["generated/schema.ts"] })}\n`,
      "utf-8",
    );
    mkdirSync(join(proj, ".build"), { recursive: true });
    writeFileSync(join(proj, ".build", "tracked.ts"), "export const tracked = 1;\n", "utf-8");
    git(proj, ["add", ".gitignore", ".aidlc-source-paths.json"]);
    git(proj, ["add", "-f", ".build/tracked.ts"]);
    git(proj, ["commit", "-qm", "ignore rules, a tracked ignored file, a registered ignored path"]);
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    writeFileSync(join(proj, ".build", "tracked.ts"), "export const tracked = 2;\n", "utf-8");
    mkdirSync(join(proj, "generated"), { recursive: true });
    writeFileSync(join(proj, "generated", "schema.ts"), "export const schema = 1;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);

    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("no Unit's review covers");
    expect(r.out).toContain(".build/tracked.ts");
    expect(r.out).toContain("generated/schema.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A stage-entry baseline the earlier walk recorded lists .DS_Store and the
  // coverage database. The walk now leaves them out; nobody touched them, so
  // they are not unclaimed changes and cost no recovery review.
  test("a stage-entry baseline recorded before files were excluded by name does not count them as unclaimed", () => {
    const finder = "\u0000\u0000finder";
    const coverage = "SQLite format 3\u0000v1";
    writeFileSync(join(proj, ".DS_Store"), finder, "utf-8");
    writeFileSync(join(proj, ".coverage"), coverage, "utf-8");
    const blob = (body: string) => `100644 ${createHash("sha256").update(body).digest("hex")}`;
    const earlierBaseline = new Map(workspaceSourceListing(proj) ?? []);
    earlierBaseline.set("\u0000.DS_Store", blob(finder));
    earlierBaseline.set("\u0000.coverage", blob(coverage));
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        "Source Baseline": writeBaselineSourceSnapshot(proj, "code-generation", earlierBaseline),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);

    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("no Unit's review covers");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #2244: a tool cache the project does not ignore is rewritten by the test
  // run during the stage. No Unit can sensibly claim it, and the refusal says the
  // way: the folder is left out by the list in .aidlc-source-paths.json. That
  // way was a dead end mid-stage: the baseline still listed the cache
  // (read as deleted) and the registry file was itself an unclaimed addition, so
  // the next approve spent a recovery review and the one after was refused again.
  test.each([
    ["forward slashes", "apps/web/.jest-cache"],
    ["Windows separators", "apps\\web\\.jest-cache"],
  ])("a cache the project does not ignore, excluded after the refusal (%s), is nobody's change", (_label, exclude) => {
    const cache = seedInTreeCache(proj);
    restartBaseline(proj);
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "alpha.ts", "beta.ts"]);
    git(proj, ["commit", "-qm", "unit code"]);
    churnInTreeCache(cache);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("5 changes made during Code Generation that no Unit's review covers");
    expect(refused.out).toContain("apps/web/.jest-cache/haste-map-abc");
    expect(refused.out).toContain(NOT_SOURCE);
    // The agent's step on a yes stands beside the refusal, not in it.
    const { error, offer_note: step } = JSON.parse(refused.out.trim().split("\n").at(-1) ?? "") as { error: string; offer_note: string };
    expect(error).not.toContain("leave-out");
    expect(step).toContain(" engine source leave-out <path> --message <id>`");
    // Nobody to say so: the run stops there, and the paths are in the line. The other two ways stay the agent's.
    const nobody = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], { AIDLC_UNATTENDED: "1" });
    expect(nobody.rc).toBe(1);
    expect(nobody.out).toContain('Refusing to complete \\"code-generation\\": 5 changes made during Code Generation');
    expect(nobody.out).toContain("a change nobody meant is undone; for a path that is neither, stop here and name it in your report: whether it is not " +
      "this project's code only the person can say, and nobody attends this run.");
    expect(nobody.out).not.toContain(".aidlc-source-paths.json");
    expect(nobody.out).not.toContain("offer_note");
    expect(refused.out).not.toContain("aidlc-log.ts");
    expect(refused.out).not.toContain("RFC");
    const requests = reviewRequestCount(proj);
    sourceRegistry(proj, { exclude: [exclude] });
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
    expect(readAllAuditShards(proj)).not.toContain("**Event**: CHANGE_ACCEPTED");
    expect(reviewRequestCount(proj)).toBe(requests);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The registry is AI-DLC's boundary file, like its settings files: writing it
  // during the stage is no Unit's change.
  test("the registry file written during the stage is AI-DLC's own, not a Unit's change", () => {
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "alpha.ts", "beta.ts"]);
    git(proj, ["commit", "-qm", "unit code"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    sourceRegistry(proj, {});
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
    expect(readAllAuditShards(proj)).not.toContain("**Event**: CHANGE_ACCEPTED");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A registered path always wins over an exclude, in the walk and here: real
  // source declared under an excluded folder is still a change nobody reviewed.
  test("a registered path under an excluded folder still counts as source", () => {
    mkdirSync(join(proj, "generated"), { recursive: true });
    writeFileSync(join(proj, "generated", "schema.ts"), "export const schema = 1;\n", "utf-8");
    writeFileSync(join(proj, "generated", "schema.ts.map"), "{}\n", "utf-8");
    sourceRegistry(proj, { paths: ["generated/schema.ts"], exclude: ["generated"] });
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "generated source, declared"]);
    restartBaseline(proj);
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "alpha.ts", "beta.ts"]);
    git(proj, ["commit", "-qm", "unit code"]);
    writeFileSync(join(proj, "generated", "schema.ts"), "export const schema = 2;\n", "utf-8");
    writeFileSync(join(proj, "generated", "schema.ts.map"), "{\"v\":2}\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("1 change made during Code Generation that no Unit's review covers (generated/schema.ts)");
    expect(refused.out).not.toContain("schema.ts.map");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A real change nobody reviewed is still refused and named, and the way the
  // line names clears it: the Unit lists the path as printed and is reviewed.
  test("a tracked file deleted during the stage is refused until the Unit that removed it lists it", () => {
    writeFileSync(join(proj, "old.ts"), "export const old = 1;\n", "utf-8");
    git(proj, ["add", "old.ts"]);
    git(proj, ["commit", "-qm", "old source"]);
    restartBaseline(proj);
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    rmSync(join(proj, "old.ts"));
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "unit code, old removed"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("1 change made during Code Generation that no Unit's review covers (old.ts)");
    expect(refused.out).toContain("lists the path in its source manifest");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }, { path: "old.ts" }]);
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A nested repository the parent does not track: a commit inside it moves its
  // own entry (the folder, mode 160000) with no file changed. Excluded after the
  // refusal, the folder's baseline entry is nobody's change too: the match is by
  // path, whatever the entry's mode.
  test("a nested repository whose HEAD moved, excluded after the refusal, is nobody's change", () => {
    const legacy = join(proj, "legacy", "old-app");
    mkdirSync(legacy, { recursive: true });
    git(legacy, ["init", "-q"]);
    git(legacy, ["config", "user.email", "t@test"]);
    git(legacy, ["config", "user.name", "t"]);
    writeFileSync(join(legacy, "legacy.js"), "module.exports = 'legacy';\n", "utf-8");
    git(legacy, ["add", "-A"]);
    git(legacy, ["commit", "-qm", "legacy seed"]);
    restartBaseline(proj);
    writeFileSync(join(proj, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(proj, "beta.ts"), "export const beta = 2;\n", "utf-8");
    git(proj, ["add", "alpha.ts", "beta.ts"]);
    git(proj, ["commit", "-qm", "unit code"]);
    writeFileSync(join(legacy, "NOTES.txt"), "touched\n", "utf-8");
    git(legacy, ["add", "-A"]);
    git(legacy, ["commit", "-qm", "touched during the stage"]);
    rmSync(join(legacy, "NOTES.txt"));
    git(legacy, ["add", "-A"]);
    git(legacy, ["commit", "-qm", "and removed"]);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("1 change made during Code Generation that no Unit's review covers (legacy/old-app)");
    const requests = reviewRequestCount(proj);
    sourceRegistry(proj, { exclude: ["legacy/old-app"] });
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
    expect(reviewRequestCount(proj)).toBe(requests);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The walk reads each repo root's own registry; so does the check. The root's
  // file does not speak for a recorded repo.
  test("a cache inside a recorded repo is excluded in that repo's own registry, not the root's", () => {
    const repoA = join(proj, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    const cache = seedInTreeCache(repoA, ".jest-cache");
    const regPath = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(regPath, "utf-8")) as Array<Record<string, unknown>>;
    rows[0].repos = ["repo-a"];
    writeFileSync(regPath, `${JSON.stringify(rows, null, 2)}\n`, "utf-8");
    appendAuditEntry(
      "STAGE_JUMPED",
      { Target: "code-generation", ...sourceBaselineAuditFields(proj, "code-generation") },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    writeFileSync(join(repoA, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    writeFileSync(join(repoA, "gamma.ts"), "export const gamma = 3;\n", "utf-8");
    writeFileSync(join(repoA, "beta.ts"), "export const beta = 2;\n", "utf-8");
    churnInTreeCache(cache);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ repo: "repo-a", path: "alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ repo: "repo-a", path: "beta.ts" }]);
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const refused = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("repo-a/.jest-cache/haste-map-abc");
    expect(refused.out).toContain("repo-a/gamma.ts");
    // A recorded repo's path prints as repo-a/gamma.ts, but a manifest takes the
    // repo and the path as two fields, so the line does not say to copy it.
    expect(refused.out).not.toContain("exactly as");
    expect(refused.out).toContain(NOT_SOURCE);
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { repo: "repo-a", path: "alpha.ts" },
      { repo: "repo-a", path: "gamma.ts" },
    ]);
    const claimed = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(claimed.rc).toBe(1);
    expect(claimed.out).toContain("no Unit's review covers");
    expect(claimed.out).toContain("repo-a/.jest-cache/haste-map-abc");
    expect(claimed.out).not.toContain("repo-a/gamma.ts");
    // Written in the wrong place (the root), the exclude changes nothing for
    // repo-a's keys, so the approve is still refused.
    sourceRegistry(proj, { exclude: ["repo-a/.jest-cache"] });
    const still = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(still.rc).toBe(1);
    const requests = reviewRequestCount(proj);
    sourceRegistry(repoA, { exclude: [".jest-cache"] });
    const done = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(done.rc, done.out).toBe(0);
    expect(readAllAuditShards(proj)).not.toContain("**Event**: CHANGE_ACCEPTED");
    expect(reviewRequestCount(proj)).toBe(requests);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // #646 - the recorded-repo layout is the DEFAULT (sibling
  // auto-discovery populates `repos` at intent creation via resolveIntentRepoSet
  // -> discoverSiblingRepos), and its fingerprint is a sha256 composite over
  // the roof's child repos rather than a single tree object. A tree-object rule
  // cannot consume that shape at all. What must hold: a clean two-unit
  // run passes, and an edit after the last review still refuses.
  test("a recorded-repo two-unit run passes clean and refuses after a post-review edit", () => {
    const repoA = join(proj, "repo-a");
    mkdirSync(repoA, { recursive: true });
    seedGitRepo(repoA);
    const regPath = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(regPath, "utf-8")) as Array<Record<string, unknown>>;
    rows[0].repos = ["repo-a"];
    writeFileSync(regPath, `${JSON.stringify(rows, null, 2)}\n`, "utf-8");
    appendAuditEntry(
      "STAGE_JUMPED",
      {
        Target: "code-generation",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const repoBoundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === repoBoundarySecond) {}

    writeFileSync(join(repoA, "alpha.ts"), "export const alpha = 1;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { repo: "repo-a", path: "alpha.ts" },
    ]);
    writeFileSync(join(repoA, "beta.ts"), "export const beta = 2;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [
      { repo: "repo-a", path: "beta.ts" },
    ]);

    const clean = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(clean.out).not.toContain("project source changed after");
    expect(clean.rc).toBe(0);

    // Now edit inside the recorded repo after the last review: must refuse.
    // Reopening without a human rejection keeps the prior per-unit receipts.
    // With accurate per-unit claims, a re-review only counts as the one
    // bounded stale-receipt recovery when the unit's claimed scope really
    // changed, so stale alpha's scope first, spend the recovery rebinding it,
    // then let a further edit invalidate the recovery receipt.
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
    writeFileSync(join(repoA, "alpha.ts"), "export const alpha = 99;\n", "utf-8");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [
      { repo: "repo-a", path: "alpha.ts" },
    ]);
    writeFileSync(join(repoA, "alpha.ts"), "export const alpha = 999;\n", "utf-8");
    const dirty = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(dirty.rc).not.toBe(0);
    expect(dirty.out).toContain(
      "workspace source changed again after the one recovery review",
    );
    expect(dirty.out).not.toContain("sync can change files");
    const home = createTestProject();
    try {
      const synced = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"], syncedFolderEnv(proj, home));
      expect(synced.rc).not.toBe(0);
      expect(synced.out).toContain(SYNC_FOLDER_WORDS);
    } finally {
      cleanupTestProject(home);
    }
    expect(dirty.out).toContain('already said what should change for stage \\"code-generation\\"');
    expect(dirty.out).toContain("their exact text unchanged");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

// The swarm path stamps receipts inside per-unit Bolt worktrees, but the MAIN
// checkout never receives the merged-back code until finalize runs - so
// recomputing the fingerprint over the main checkout at a settle approve
// always mismatches every worktree-stamped receipt, deadlocking a run that
// never edited anything. isSettledSwarmForArtifactGuard's exemption (also
// used for the produces-existence guard, t185) skips the fingerprint
// reconciliation once every DAG unit has converged.
describe("t314 settled-swarm exemption from fingerprint reconciliation (#646 review P1#2)", () => {
  let proj: string;
  const UNITS = ["alpha", "beta"];

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    seedGitRepo(proj);
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
    // Autonomy grant: append the field beside Scope (fixture ships without it).
    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(
        /^(- \*\*Scope\*\*: .*)$/m,
        "$1\n- **Construction Autonomy Mode**: autonomous",
      ),
    );
    // A valid two-unit DAG in the compiled runtime graph (isSettledSwarmForArtifactGuard
    // reads this, not the units-generation doc).
    writeFileSync(
      join(seededRecordDir(proj), "runtime-graph.json"),
      `${JSON.stringify({
        bolt_dag: { units: UNITS.map((name) => ({ name, depends_on: [] })), batches: [UNITS] },
      })}\n`,
    );
    // Referee convergence rows for every unit, carrying the attempt-identity
    // stamp (Stage + Run floor). Current v2 uses the no-boundary sentinel when
    // the fixture has no STAGE_STARTED row.
    const shard = seededAuditShard(proj);
    mkdirSync(join(shard, ".."), { recursive: true });
    const rows = UNITS.map((unit, i) =>
      [
        "## Swarm Unit Converged",
        `**Timestamp**: 2026-07-18T00:00:0${i}.000Z`,
        "**Event**: SWARM_UNIT_CONVERGED",
        `**Unit name**: ${unit}`,
        "**Stage**: code-generation",
        "**Run floor**: unstarted#0",
        "",
        "---",
        "",
      ].join("\n"),
    ).join("");
    writeFileSync(shard, rows, { flag: "a" });
    for (const unit of UNITS) recordReview(proj, "code-generation", REVIEWER, unit);
  });

  afterEach(() => cleanupTestProject(proj));

  test("approve refuses a settled swarm without a main-checkout source-merge chain", () => {
    // Simulates the worktree code never having merged into the main checkout:
    // the recorded receipts' fingerprints (stamped in this test's proj, since
    // no real worktree is involved here) no longer match the current tree.
    writeFileSync(join(proj, "app.ts"), "export const answer = 999;\n", "utf-8");
    const r = guarded(proj, ["gate-start", "code-generation"]);
    expect(r.rc).toBe(1);
    expect(r.out).toContain(
      "no current-attempt post-merge main-checkout source binding",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

// `reviewerReceiptError` (aidlc-swarm.ts) accepted any terminal READY/NOT-READY
// verdict and never read the receipt's own Source Fingerprint, so finalize
// could merge a unit whose worktree source was edited after its review.
describe("t314 swarm finalize source-fingerprint check (#646 review P1#3)", () => {
  const fixtures: string[] = [];
  const extraDirs: string[] = [];
  afterAll(() => {
    for (const f of fixtures) cleanupWorktreeFixture(f);
    for (const f of extraDirs) rmSync(f, { recursive: true, force: true });
  });

  // Mirrors t134's makeSwarmFixture, but seeded with Current Stage:
  // code-generation (a workspace_requires stage) instead of functional-design,
  // so aidlc-log.ts review actually stamps a Source Fingerprint to check.
  // `ignored` adds the project's own ignore lines, committed before the stage starts.
  function makeFixture(ignored: readonly string[] = []): string {
    const proj = setupWorktreeFixture();
    fixtures.push(proj);
    if (process.platform === "win32") {
      // Fresh fixture repositories do not inherit the runner checkout's local
      // config. Deep review records need Git's long-path support, and checkout
      // must preserve the real symlinks that these source-binding cases create.
      git(proj, ["config", "core.longpaths", "true"]);
      git(proj, ["config", "core.symlinks", "true"]);
    }
    git(proj, ["config", "user.email", "t@test"]);
    git(proj, ["config", "user.name", "t"]);
    // The fixture ships with a pre-populated `Bolt Refs: [foo]` for its own
    // (unrelated) worktree-lifecycle purpose - clear it so a fresh `prepare` for
    // any unit name here doesn't collide with a stale ref.
    const seeded = readFileSync(join(FIXTURES_DIR, "state-construction-with-worktree.md"), "utf-8")
      .replace(/^(- \*\*Bolt Refs\*\*: ).*$/m, "$1");
    writeFileSync(seededStateFile(proj), seeded);
    mkdirSync(seededAuditDir(proj), { recursive: true });
    writeFileSync(join(seededAuditDir(proj), "fixture.md"), "# AI-DLC Audit Log\n");
    writeFileSync(
      join(proj, ".gitignore"),
      [
        "aidlc/active-space",
        "aidlc/.aidlc-engine/clone-id",
        "aidlc/spaces/*/intents/active-intent",
        "aidlc/spaces/*/intents/*/runtime-graph.json",
        "aidlc/spaces/*/intents/*/.aidlc-*",
        "aidlc/spaces/*/intents/*/audit/",
        ...ignored,
        "",
      ].join("\n"),
    );
    git(proj, ["add", "-A"]);
    git(proj, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--amend", "--no-edit"]);
    appendAuditEntry(
      "WORKFLOW_STARTED",
      {
        Scope: "feature",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    return proj;
  }

  function wtPath(proj: string, unit: string): string {
    return worktreePath(proj, fixtureIntentId8(proj), unit);
  }

  function ensureDagUnit(proj: string, unit: string): void {
    seedBoltDag(proj, [unit]);
  }

  function runSwarm(
    proj: string,
    args: string[],
    extraEnv?: Record<string, string>,
  ): { rc: number; out: string; stderr: string; diagnostic: string } {
    if (args[0] === "prepare") {
      const unitsIndex = args.indexOf("--units");
      if (unitsIndex !== -1 && args[unitsIndex + 1]) {
        seedBoltDag(proj, args[unitsIndex + 1].split(","));
      }
    }
    approveSuppliedCheckCommand(proj, args);
    const startedNs = process.hrtime.bigint();
    const wallStartedMs = Date.now();
    const r = spawnSync(BUN, [SWARM_TOOL, "--project-dir", proj, ...args], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: proj,
      encoding: "utf-8",
      env: { ...process.env, ...extraEnv },
    });
    const spawnError = r.error as NodeJS.ErrnoException | undefined;
    return {
      rc: r.status ?? -1,
      out: r.stdout ?? "",
      stderr: r.stderr ?? "",
      // Keep stdout parseable for existing callers while retaining failures
      // which the CLI reports only on stderr (including spawn errors).
      diagnostic: [r.stdout, r.stderr, JSON.stringify({
        command: args,
        elapsedMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
        wallElapsedMs: Date.now() - wallStartedMs,
        status: r.status,
        signal: r.signal,
        error: spawnError ? {
          code: spawnError.code, errno: spawnError.errno, syscall: spawnError.syscall, message: spawnError.message,
        } : null,
      })]
        .filter(Boolean).join("\n"),
    };
  }

  function addNestedSubmodule(
    proj: string,
    nestedGitignore: string,
  ): void {
    const nestedOrigin = mkdtempSync(
      join(tmpdir(), "aidlc-t304-nested-origin-"),
    );
    const outerOrigin = mkdtempSync(
      join(tmpdir(), "aidlc-t304-outer-origin-"),
    );
    extraDirs.push(nestedOrigin, outerOrigin);
    seedGitRepo(nestedOrigin);
    writeFileSync(join(nestedOrigin, ".gitignore"), nestedGitignore);
    git(nestedOrigin, ["add", ".gitignore"]);
    git(nestedOrigin, ["commit", "-qm", "nested ignore policy"]);

    seedGitRepo(outerOrigin);
    git(outerOrigin, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      nestedOrigin,
      "vendor/nested",
    ]);
    git(outerOrigin, ["commit", "-qm", "add nested submodule"]);

    git(proj, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      outerOrigin,
      "vendor/outer",
    ]);
    git(proj, ["commit", "-qm", "add outer submodule"]);
  }

  test("finalize refuses a claimed unit whose worktree source changed after its terminal review", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "foo");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "foo", "--base", "main"]);
    const wt = wtPath(proj, "foo");
    writeFileSync(join(wt, "foo.ts"), "export const foo = 1;\n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, "foo");
    expect(readAllAuditShards(wt)).toContain("**Source Fingerprint**: ");

    writeFileSync(join(wt, "foo.ts"), "export const foo = 2; // edited after review\n", "utf-8");
    const f = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "foo",
      "--claimed",
      "foo",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('foo.ts')"`,
    ]);
    expect(f.rc).toBe(2);
    const env = JSON.parse(f.out);
    const row = env.units.find((u: { unit: string }) => u.unit === "foo");
    expect(row?.status).toBe("failed");
    expect(row?.detail).toContain("source-fingerprint mismatch");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("dependency churn after review neither invalidates swarm convergence nor enters the Source Commit", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "deps", "--base", "main"]);
    const wt = wtPath(proj, "deps");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    const dependency = join(wt, "node_modules", "pkg", "cache.js");
    mkdirSync(join(dependency, ".."), { recursive: true });
    writeFileSync(dependency, "module.exports = 1;\n");
    recordReview(wt, "code-generation", REVIEWER, "deps");

    writeFileSync(dependency, "module.exports = 2;\n");
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "deps",
      "--claimed",
      "deps",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: deps[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("reviewed.ts");
    expect(tree.stdout).not.toContain("node_modules/");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a stray .DS_Store or coverage file after review neither blocks an exact claim nor enters the Source Commit", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "junk", "--base", "main"]);
    const wt = wtPath(proj, "junk");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    recordReview(wt, "code-generation", REVIEWER, "junk", "READY", [{ path: "reviewed.ts" }]);

    // Finder and a coverage run drop files beside the reviewed source.
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "src", ".DS_Store"), "\u0000\u0000finder");
    writeFileSync(join(wt, ".coverage"), "SQLite format 3\u0000v1");
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "junk",
      "--claimed",
      "junk",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.diagnostic).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: junk[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("reviewed.ts");
    expect(tree.stdout).not.toContain(".DS_Store");
    expect(tree.stdout).not.toContain(".coverage");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A shop whose test command writes a report folder per run and rewrites its
  // coverage, both kept out of Git by its committed .gitignore.
  function shopWithIgnoredTestOutput(policy: string, ignored: readonly string[] = []) {
    const proj = makeFixture([".ci-runs/", ".coverage/", ...ignored]);
    if (policy !== "strict") {
      const statePath = seededStateFile(proj);
      writeFileSync(statePath, readFileSync(statePath, "utf-8")
        .replace(/^- \*\*Change Control\*\*: .*$/m, `- **Guard Policy**: ${policy} (set by you)`));
    }
    return proj;
  }

  function prepareShop(proj: string): string {
    ensureDagUnit(proj, "shop");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "shop", "--base", "main"]);
    return wtPath(proj, "shop");
  }

  function testRun(wt: string, n: number): void {
    mkdirSync(join(wt, ".ci-runs", `run-${n}`), { recursive: true });
    writeFileSync(join(wt, ".ci-runs", `run-${n}`, "result.xml"), `<testsuite tests="1" run="${n}"/>\n`);
    mkdirSync(join(wt, ".coverage"), { recursive: true });
    writeFileSync(join(wt, ".coverage", "lcov.info"), `TN:${n}\n`);
  }

  function finalizeShop(proj: string, file: string) {
    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", "shop", "--claimed", "shop",
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('${file}')"`,
    ]);
    const row = (JSON.parse(finalized.out) as { units: Array<{ unit: string; detail?: string; change_notices?: string[] }> })
      .units.find((unit) => unit.unit === "shop");
    return { finalized, row };
  }

  function shopSourceCommit(proj: string): string {
    const commit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: shop[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/
      .exec(readAllAuditShards(proj))?.[1];
    expect(commit).toBeDefined();
    return commit ?? "";
  }

  function filesIn(proj: string, commit: string): string[] {
    const tree = spawnSync("git", ["-C", proj, "ls-tree", "-r", "--name-only", commit], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
    });
    expect(tree.status).toBe(0);
    return tree.stdout.split("\n").filter(Boolean);
  }

  const testOutput = (files: string[]) => files.filter((file) => file.startsWith(".ci-runs/") || file.startsWith(".coverage/"));

  for (const policy of ["relaxed", "off"]) {
    test(`with Guard Policy ${policy}, test output the project's .gitignore keeps out rides no Source Commit and never lands`, () => {
      const proj = shopWithIgnoredTestOutput(policy);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      // The reviewer runs the tests, and finalize's check runs them again.
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }], true, () => testRun(wt, 1));
      testRun(wt, 2);
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      expect(finalized.rc, finalized.diagnostic).toBe(0);
      const files = filesIn(proj, shopSourceCommit(proj));
      expect(files).toContain("cart.ts");
      expect(testOutput(files)).toEqual([]);

      const merged = spawnSync(BUN, [WORKTREE_TOOL, "merge", "--slug", "shop", "--target", "main", "--strategy", "squash", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8",
      });
      expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
      const tracked = spawnSync("git", ["-C", proj, "ls-files", "--", "cart.ts", ".ci-runs", ".coverage"], { encoding: "utf-8" });
      expect(tracked.stdout.split("\n").filter(Boolean)).toEqual(["cart.ts"]);
      // A move only in files Git ignores is no change to the reviewed code: nothing is said or recorded as kept.
      expect(row?.change_notices ?? []).toEqual([]);
      expect(readAllAuditShards(proj)).not.toContain("Kept the change.");
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  function landShop(proj: string) {
    return spawnSync(BUN, [WORKTREE_TOOL, "merge", "--slug", "shop", "--target", "main", "--strategy", "squash", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8",
    });
  }

  const MISMATCH = "the reviewed source no longer matches its worktree's fingerprint";

  test("under strict, test output a run writes after the review no longer sends the Unit back", () => {
    const proj = shopWithIgnoredTestOutput("strict");
    const wt = prepareShop(proj);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    testRun(wt, 1);
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
    testRun(wt, 2);
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
    expect(row?.change_notices ?? []).toEqual([]);
    expect(testOutput(filesIn(proj, shopSourceCommit(proj)))).toEqual([]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, test output written while the reviewer works and again after still lands the Unit", () => {
    const proj = shopWithIgnoredTestOutput("strict");
    const wt = prepareShop(proj);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }], true, () => testRun(wt, 1));
    testRun(wt, 2);
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
    expect(row?.change_notices ?? []).toEqual([]);
    expect(landShop(proj).status).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("beside test output, a tracked file edited after the review still sends a strict Unit back and is kept under relaxed", () => {
    for (const policy of ["strict", "relaxed"]) {
      const proj = shopWithIgnoredTestOutput(policy);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      testRun(wt, 1);
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
      testRun(wt, 2);
      writeFileSync(join(wt, "README.md"), "# The shop, edited after the review\n");
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      if (policy === "strict") {
        expect(finalized.rc).toBe(2);
        expect(row?.detail).toContain(MISMATCH);
        continue;
      }
      expect(finalized.rc, finalized.diagnostic).toBe(0);
      expect(row?.change_notices).toEqual([
        "The shop Unit's code changed after it was reviewed. Kept the change.",
        "The shop Unit also changed README.md outside its planned files. Kept them.",
      ]);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, an ignored file the project registers as source, claimed and edited after the review, still sends the Unit back", () => {
    const proj = shopWithIgnoredTestOutput("strict", ["gen/"]);
    writeFileSync(join(proj, ".aidlc-source-paths.json"), `${JSON.stringify({ version: 1, paths: ["gen/client.ts"] })}\n`);
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "the shop registers its generated client as source"]);
    const wt = prepareShop(proj);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    mkdirSync(join(wt, "gen"), { recursive: true });
    writeFileSync(join(wt, "gen", "client.ts"), "export const client = 1;\n");
    testRun(wt, 1);
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }, { path: "gen/client.ts" }]);
    testRun(wt, 2);
    writeFileSync(join(wt, "gen", "client.ts"), "export const client = 2;\n");
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc).toBe(2);
    expect(row?.detail).toContain(MISMATCH);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("when the listing the review's request kept is not on this machine, a move is told as before", () => {
    for (const policy of ["strict", "relaxed"]) {
      const proj = shopWithIgnoredTestOutput(policy);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      testRun(wt, 1);
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
      testRun(wt, 2);
      // The request kept its listing as workspace-<fingerprint>.tsv in the Unit's record; it goes missing.
      const kept = (readdirSync(seededRecordDir(wt), { recursive: true }) as string[])
        .filter((path) => /(^|[\\/])workspace-[0-9a-f]{12}\.tsv$/.test(path));
      expect(kept.length).toBeGreaterThan(0);
      for (const path of kept) renameSync(join(seededRecordDir(wt), path), join(seededRecordDir(wt), `${path}.gone`));
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      if (policy === "strict") {
        expect(finalized.rc).toBe(2);
        expect(row?.detail).toContain(MISMATCH);
        continue;
      }
      expect(finalized.rc, finalized.diagnostic).toBe(0);
      expect(row?.change_notices).toEqual(["The shop Unit's code changed after it was reviewed. Kept the change."]);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("when the listing the review's request kept is gone, test output written before the landing still stops it", () => {
    for (const policy of ["strict", "relaxed"]) {
      const proj = shopWithIgnoredTestOutput(policy);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      testRun(wt, 1);
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
      const kept = (readdirSync(seededRecordDir(wt), { recursive: true }) as string[])
        .filter((path) => /(^|[\\/])workspace-[0-9a-f]{12}\.tsv$/.test(path));
      expect(kept.length).toBeGreaterThan(0);
      for (const path of kept) renameSync(join(seededRecordDir(wt), path), join(seededRecordDir(wt), `${path}.gone`));
      testRun(wt, 2);
      const merged = landShop(proj);
      expect(merged.status, policy).not.toBe(0);
      expect(`${merged.stdout}${merged.stderr}`).toContain("refusing to merge: the worktree source no longer matches the state this unit converged with");
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("test output a run writes between finalize and the landing does not stop the landing", () => {
    for (const policy of ["strict", "relaxed"]) {
      const proj = shopWithIgnoredTestOutput(policy);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      testRun(wt, 1);
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
      testRun(wt, 2);
      const merged = landShop(proj);
      expect(merged.status, `${policy}: ${merged.stdout}${merged.stderr}`).toBe(0);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, test output the project's .gitignore keeps out is no write outside the Unit's planned files", () => {
    const proj = shopWithIgnoredTestOutput("strict");
    const wt = prepareShop(proj);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    testRun(wt, 1);
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
    expect(row?.change_notices ?? []).toEqual([]);
    expect(testOutput(filesIn(proj, shopSourceCommit(proj)))).toEqual([]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("beside ignored test output, a file Git does not ignore and an ignored file registered as source still land, named once", () => {
    const proj = shopWithIgnoredTestOutput("relaxed", ["gen/"]);
    writeFileSync(join(proj, ".aidlc-source-paths.json"), `${JSON.stringify({ version: 1, paths: ["gen/client.ts"] })}\n`);
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "the shop registers its generated client as source"]);
    const wt = prepareShop(proj);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
    testRun(wt, 1);
    mkdirSync(join(wt, "gen"), { recursive: true });
    writeFileSync(join(wt, "gen", "client.ts"), "export const client = 1;\n");
    writeFileSync(join(wt, "notes.xml"), "<notes/>\n");
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc, finalized.diagnostic).toBe(0);
    expect(row?.change_notices).toContain(
      "The shop Unit also changed gen/client.ts, notes.xml outside its planned files. Kept them.",
    );
    const files = filesIn(proj, shopSourceCommit(proj));
    expect(files).toEqual(expect.arrayContaining(["cart.ts", "gen/client.ts", "notes.xml"]));
    expect(testOutput(files)).toEqual([]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an ignored file the project tracks rides the Source Commit with the Unit's edit, and its deletion is still named", () => {
    for (const edit of ["edited", "deleted"]) {
      const proj = shopWithIgnoredTestOutput("relaxed", ["gen/"]);
      mkdirSync(join(proj, "gen"), { recursive: true });
      writeFileSync(join(proj, "gen", "client.ts"), "export const client = 0;\n");
      git(proj, ["add", "-f", "gen/client.ts"]);
      git(proj, ["commit", "-qm", "the shop tracks one generated file"]);
      const wt = prepareShop(proj);
      writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
      if (edit === "edited") {
        writeFileSync(join(wt, "gen", "client.ts"), "export const client = 1;\n");
      } else {
        // The worker drops the file and commits that in its own checkout.
        git(wt, ["rm", "-q", "gen/client.ts"]);
        git(wt, ["commit", "-qm", "drop the generated client"]);
      }
      recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
      testRun(wt, 1);
      const { finalized, row } = finalizeShop(proj, "cart.ts");
      expect(finalized.rc, finalized.diagnostic).toBe(0);
      expect(row?.change_notices, edit).toContain("The shop Unit also changed gen/client.ts outside its planned files. Kept them.");
      const commit = shopSourceCommit(proj);
      if (edit === "edited") {
        const shown = spawnSync("git", ["-C", proj, "show", `${commit}:gen/client.ts`], { encoding: "utf-8" });
        expect(shown.stdout).toBe("export const client = 1;\n");
      } else {
        expect(filesIn(proj, commit)).not.toContain("gen/client.ts");
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a Git checkout the worker committed under an ignore line rides the Source Commit and is named", () => {
    const proj = shopWithIgnoredTestOutput("relaxed", ["vendor/"]);
    const wt = prepareShop(proj);
    const lib = join(wt, "vendor", "lib");
    mkdirSync(lib, { recursive: true });
    git(lib, ["init", "-q"]);
    git(lib, ["config", "user.email", "t@test"]);
    git(lib, ["config", "user.name", "t"]);
    writeFileSync(join(lib, "index.ts"), "export const lib = 1;\n");
    git(lib, ["add", "-A"]);
    git(lib, ["commit", "-qm", "lib"]);
    git(wt, ["add", "-f", "vendor/lib"]);
    git(wt, ["commit", "-qm", "vendor the lib"]);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc, row?.detail ?? finalized.diagnostic).toBe(0);
    expect(filesIn(proj, shopSourceCommit(proj))).toContain("vendor/lib");
    // The checkout is named by its own path; the files inside it are its own repository's.
    expect(row?.change_notices).toContain("The shop Unit also changed vendor/lib outside its planned files. Kept them.");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a Git checkout inside the Unit's checkout, under an ignore line, still stops finalize with its own step", () => {
    const proj = shopWithIgnoredTestOutput("relaxed", ["vendor/"]);
    const wt = prepareShop(proj);
    const lib = join(wt, "vendor", "lib");
    mkdirSync(lib, { recursive: true });
    git(lib, ["init", "-q"]);
    git(lib, ["config", "user.email", "t@test"]);
    git(lib, ["config", "user.name", "t"]);
    writeFileSync(join(lib, "index.ts"), "export const lib = 1;\n");
    git(lib, ["add", "-A"]);
    git(lib, ["commit", "-qm", "lib"]);
    writeFileSync(join(wt, "cart.ts"), "export const cart = [];\n");
    recordReview(wt, "code-generation", REVIEWER, "shop", "READY", [{ path: "cart.ts" }]);
    const { finalized, row } = finalizeShop(proj, "cart.ts");
    expect(finalized.rc).toBe(2);
    expect(row?.detail).toBe(
      "cannot bind embedded Git checkout vendor/lib: it is not a tracked submodule. Use git submodule add so the parent " +
        "records a gitlink and .gitmodules recovery metadata, or flatten/remove the embedded checkout before re-running review.",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a setting recorded in the worktree after review neither blocks the claim nor enters the Source Commit", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "configured", "--base", "main"]);
    const wt = wtPath(proj, "configured");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    recordReview(wt, "code-generation", REVIEWER, "configured", "READY", [{ path: "reviewed.ts" }]);

    // A kill switch recorded while the unit runs is AI-DLC's setting, not its code.
    writeFileSync(join(wt, "aidlc.settings.local.json"), `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses: ["AIDLC_DISABLE_SENSORS"] } })}\n`);
    writeFileSync(join(wt, "aidlc.settings.json"), `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, swarm: true } })}\n`);
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "configured",
      "--claimed",
      "configured",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.diagnostic).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: configured[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("reviewed.ts");
    expect(tree.stdout).not.toContain("aidlc.settings");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a Bolt merge lands the reviewed source and leaves a setting committed in its worktree behind, saying so", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "tuned", "--base", "main"]);
    const wt = wtPath(proj, "tuned");
    writeFileSync(join(wt, "tuned.ts"), "export const tuned = true;\n");
    recordReview(wt, "code-generation", REVIEWER, "tuned");
    // A switch committed in the Bolt worktree after review: the Source Commit
    // keeps the base's settings, so it never lands unreviewed.
    writeFileSync(join(wt, "aidlc.settings.json"), `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses: ["AIDLC_DISABLE_SENSORS"] } })}\n`);
    git(wt, ["add", "--", "aidlc.settings.json"]);
    git(wt, ["commit", "-qm", "record a switch after review"]);
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "tuned",
      "--claimed",
      "tuned",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('tuned.ts')"`,
    ]);
    expect(finalized.rc, finalized.diagnostic).toBe(0);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: tuned[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      readAllAuditShards(proj),
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync("git", ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(tree.stdout).toContain("tuned.ts");
    expect(tree.stdout).not.toContain("aidlc.settings");
    const intent = readFileSync(join(proj, "aidlc", "spaces", "default", "intents", "active-intent"), "utf-8").trim();
    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "tuned", "--target", "main",
      "--strategy", "squash", "--intent", intent, "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(merge.status, `${merge.stdout}${merge.stderr}`).toBe(0);
    expect(existsSync(join(proj, "tuned.ts"))).toBe(true);
    expect(existsSync(join(proj, "aidlc.settings.json"))).toBe(false);
    const notice = "aidlc.settings.json changed in the Unit's worktree and was not merged; record settings in your own checkout with ";
    expect(merge.stderr).toContain(`note: ${notice}`);
    const result = JSON.parse(merge.stdout.trim().split("\n").pop() ?? "{}") as { notices?: string[] };
    expect(result.notices?.[0]).toContain(notice);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a swarm review recorded before files were excluded by name still finalizes after upgrading", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "upgraded", "--base", "main"]);
    const wt = wtPath(proj, "upgraded");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    writeFileSync(join(wt, ".DS_Store"), "\u0000\u0000finder");
    recordReview(wt, "code-generation", REVIEWER, "upgraded", "READY", [{ path: "reviewed.ts" }]);
    // The earlier walk bound .DS_Store, so the review it recorded carries that value.
    const earlier = _legacyWorkspaceSourceFingerprintForTests(workspaceSourceFingerprint(wt) as string);
    expect(earlier).not.toBeNull();
    const shard = seededAuditShard(wt);
    rewriteRecordedSourceBinding(wt, earlier as string);
    writeFileSync(
      shard,
      readFileSync(shard, "utf-8")
        .replace(/^\*\*Source Fingerprint\*\*: .*$/gm, `**Source Fingerprint**: ${earlier}`)
        .replace(/^\*\*Request Source Fingerprint\*\*: .*$/gm, `**Request Source Fingerprint**: ${earlier}`),
      "utf-8",
    );
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "upgraded",
      "--claimed",
      "upgraded",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.out).not.toContain("source-fingerprint mismatch");
    expect(finalized.rc, finalized.diagnostic).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a hard-excluded dependency symlink added after review cannot enter the Source Commit", () => {
    const proj = makeFixture();
    const external = mkdtempSync(join(tmpdir(), "aidlc-t304-dependency-link-"));
    extraDirs.push(external);
    writeFileSync(join(external, "pkg.js"), "module.exports = 'unreviewed';\n");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "dep-link", "--base", "main"]);
    const wt = wtPath(proj, "dep-link");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    recordReview(wt, "code-generation", REVIEWER, "dep-link");

    symlinkSync(external, join(wt, "node_modules"), "dir");
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "dep-link",
      "--claimed",
      "dep-link",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: dep-link[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).not.toContain("node_modules");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("finalize rejects an external source symlink before minting Source Commit authority", () => {
    const proj = makeFixture();
    const external = mkdtempSync(join(tmpdir(), "aidlc-t314-external-source-"));
    extraDirs.push(external);
    const target = join(proj, "tracked-target.ts");
    writeFileSync(target, "export const target = 'reviewed';\n");
    symlinkSync(target, join(external, "hop"), "file");
    symlinkSync(join(external, "hop"), join(proj, "outside.ts"), "file");
    git(proj, ["add", "--", "tracked-target.ts", "outside.ts"]);
    git(proj, ["commit", "-qm", "add out-and-back source link"]);
    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "external-link",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "external-link");
    writeFileSync(join(wt, "unit.ts"), "export const unit = true;\n");
    recordReview(
      wt,
      "code-generation",
      REVIEWER,
      "external-link",
      "READY",
      [{ path: "unit.ts" }],
    );

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "external-link",
      "--claimed",
      "external-link",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('unit.ts')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "external-link",
    );
    expect(row?.detail).toContain(
      "cannot bind external source symlink target (outside.ts)",
    );
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: external-link/,
    );
    const refs = spawnSync(
      "git",
      [
        "-C",
        proj,
        "for-each-ref",
        reviewedSourceRefPrefix(fixtureIntentId8(proj), "external-link"),
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(refs.status).toBe(0);
    expect(refs.stdout.trim()).toBe("");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("clean-filtered generated and harness files stay at HEAD in the Source Commit", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "filtered-excluded");
    git(proj, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(
      join(proj, ".gitattributes"),
      ".cache/** filter=tidy\n.claude/** filter=tidy\n",
    );
    // A tracked file under build/ or dist/ stops finalize instead
    // (t-swarm-tracked-build-source); .cache is left out by another rule.
    mkdirSync(join(proj, ".cache"), { recursive: true });
    mkdirSync(join(proj, ".claude", "tools", "data"), { recursive: true });
    writeFileSync(
      join(proj, ".claude", "tools", "data", "harness.json"),
      `${JSON.stringify({ name: "claude" })}\n`,
    );
    writeFileSync(join(proj, ".cache", "out.js"), "BASELINE_GENERATED\n");
    writeFileSync(join(proj, ".claude", "managed.md"), "BASELINE_HARNESS\n");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "tracked filtered exclusions"]);

    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "filtered-excluded",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "filtered-excluded");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    recordReview(wt, "code-generation", REVIEWER, "filtered-excluded");
    writeFileSync(join(wt, ".cache", "out.js"), "UNREVIEWED_GENERATED   \n");
    writeFileSync(
      join(wt, ".claude", "managed.md"),
      "UNREVIEWED_HARNESS   \n",
    );

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "filtered-excluded",
      "--claimed",
      "filtered-excluded",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: filtered-excluded[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      readAllAuditShards(proj),
    )?.[1];
    expect(sourceCommit).toBeDefined();
    for (const [path, expected] of [
      [".cache/out.js", "BASELINE_GENERATED\n"],
      [".claude/managed.md", "BASELINE_HARNESS\n"],
    ] as const) {
      const shown = spawnSync(
        "git",
        ["-C", proj, "show", `${sourceCommit}:${path}`],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      );
      expect(shown.status, `${shown.stdout}${shown.stderr}`).toBe(0);
      expect(shown.stdout).toBe(expected);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("registered clean-filtered generated source keeps reviewed raw bytes", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "filtered-registered");
    git(proj, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(proj, ".gitattributes"), "dist/** filter=tidy\n");
    git(proj, ["add", ".gitattributes"]);
    git(proj, ["commit", "-qm", "configure generated source filter"]);

    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "filtered-registered",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "filtered-registered");
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
    );
    mkdirSync(join(wt, "dist"), { recursive: true });
    const reviewed = "export const worker = 'reviewed';   \n";
    writeFileSync(join(wt, "dist", "worker.js"), reviewed);
    recordReview(wt, "code-generation", REVIEWER, "filtered-registered");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "filtered-registered",
      "--claimed",
      "filtered-registered",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('dist/worker.js')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: filtered-registered[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      readAllAuditShards(proj),
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const shown = spawnSync(
      "git",
      ["-C", proj, "show", `${sourceCommit}:dist/worker.js`],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(shown.status, `${shown.stdout}${shown.stderr}`).toBe(0);
    expect(shown.stdout).toBe(reviewed);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("ordinary ignored and registered binary source enter the bound Source Commit and later merge", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "ignored", "--base", "main"]);
    const wt = wtPath(proj, "ignored");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}ignored-source.ts\ndist/\n`,
    );
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({
        version: 1,
        paths: ["dist/module.wasm", "ignored-source.ts"],
      })}\n`,
    );
    mkdirSync(join(wt, "dist"), { recursive: true });
    writeFileSync(join(wt, "dist", "module.wasm"), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
    writeFileSync(
      join(wt, "ignored-source.ts"),
      "export const ignored = 'reviewed and merged';\n",
    );
    recordReview(wt, "code-generation", REVIEWER, "ignored");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "ignored",
      "--claimed",
      "ignored",
      "--check-cmd",
      `"${process.execPath}" -e "const fs=require('fs');fs.accessSync('ignored-source.ts');fs.accessSync('dist/module.wasm')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: ignored[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("ignored-source.ts");
    expect(tree.stdout).toContain("dist/module.wasm");

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "ignored",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    expect(readFileSync(join(proj, "ignored-source.ts"), "utf-8")).toContain(
      "reviewed and merged",
    );
    expect(readFileSync(join(proj, "dist", "module.wasm"))).toEqual(
      Buffer.from([0, 1, 2, 3]),
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("registered source through an internal generated-boundary symlink finalizes and merges", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "linked", "--base", "main"]);
    const wt = wtPath(proj, "linked");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}generated-src/worker.js\n`,
    );
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({
        version: 1,
        paths: ["dist/worker.js"],
      })}\n`,
    );
    mkdirSync(join(wt, "generated-src"), { recursive: true });
    writeFileSync(
      join(wt, "generated-src", "worker.js"),
      "export const linked = 'reviewed';\n",
    );
    symlinkSync("generated-src", join(wt, "dist"), "dir");
    recordReview(wt, "code-generation", REVIEWER, "linked");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "linked",
      "--claimed",
      "linked",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('dist/worker.js')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: linked[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("dist");
    expect(tree.stdout).toContain("generated-src/worker.js");

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "linked",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    expect(
      readFileSync(join(proj, "generated-src", "worker.js"), "utf-8"),
    ).toContain("reviewed");
    const mergedLink = lstatSync(join(proj, "dist"));
    if (mergedLink.isSymbolicLink()) {
      expect(readlinkSync(join(proj, "dist"))).toBe("generated-src");
    } else {
      expect(readFileSync(join(proj, "dist"), "utf-8").trim()).toBe(
        "generated-src",
      );
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a staged registered-source deletion remains deleted in the Source Commit and merge", () => {
    const proj = makeFixture();
    writeFileSync(
      join(proj, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["dist/worker.js"] })}\n`,
    );
    mkdirSync(join(proj, "dist"), { recursive: true });
    writeFileSync(join(proj, "dist", "worker.js"), "export const stale = true;\n");
    git(proj, ["add", ".aidlc-source-paths.json", "dist/worker.js"]);
    git(proj, ["commit", "-qm", "tracked registered source"]);
    appendAuditEntry(
      "STAGE_JUMPED",
      {
        Target: "code-generation",
        ...sourceBaselineAuditFields(proj, "code-generation"),
      },
      proj,
    );
    const deletionBoundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === deletionBoundarySecond) {}

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "deleted", "--base", "main"]);
    const wt = wtPath(proj, "deleted");
    rmSync(join(wt, "dist", "worker.js"));
    git(wt, ["add", "-A", "--", "dist/worker.js"]);
    recordReview(
      wt,
      "code-generation",
      REVIEWER,
      "deleted",
      "READY",
      [
        { path: ".aidlc-source-paths.json" },
        { path: "dist/worker.js" },
      ],
    );

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "deleted",
      "--claimed",
      "deleted",
      "--check-cmd",
      `"${process.execPath}" -e "process.exit(require('fs').existsSync('dist/worker.js')?1:0)"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: deleted[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).not.toContain("dist/worker.js");

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "deleted",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    expect(existsSync(join(proj, "dist", "worker.js"))).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an internal symlink sorted before its real directory cannot suppress ignored source from the Source Commit", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "alias", "--base", "main"]);
    const wt = wtPath(proj, "alias");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}z-source/ignored-source.ts\n`,
    );
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({
        version: 1,
        paths: ["z-source/ignored-source.ts"],
      })}\n`,
    );
    mkdirSync(join(wt, "z-source"), { recursive: true });
    writeFileSync(
      join(wt, "z-source", "ignored-source.ts"),
      "export const aliased = 'reviewed';\n",
    );
    symlinkSync("z-source", join(wt, "a-link"), "dir");
    recordReview(wt, "code-generation", REVIEWER, "alias");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "alias",
      "--claimed",
      "alias",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('a-link/ignored-source.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: alias[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain("a-link");
    expect(tree.stdout).toContain("z-source/ignored-source.ts");

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "alias",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    expect(
      readFileSync(join(proj, "z-source", "ignored-source.ts"), "utf-8"),
    ).toContain("reviewed");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("swarm source and exclusion batching stay below Windows command-line limits", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "argv", "--base", "main"]);
    const wt = wtPath(proj, "argv");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}ignored-*.ts\n`,
    );
    const names: string[] = [];
    for (let i = 0; i < 400; i++) {
      const name = `ignored-${String(i).padStart(3, "0")}-${"x".repeat(72)}.ts`;
      names.push(name);
      writeFileSync(join(wt, name), `export const value${i} = ${i};\n`);
    }
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: names })}\n`,
    );
    recordReview(wt, "code-generation", REVIEWER, "argv");
    const dependencyTarget = mkdtempSync(
      join(tmpdir(), "aidlc-t304-argv-dependency-"),
    );
    extraDirs.push(dependencyTarget);
    writeFileSync(join(dependencyTarget, "pkg.js"), "module.exports = true;\n");
    for (let i = 0; i < 320; i++) {
      const parent = join(
        wt,
        "packages",
        `excluded-${String(i).padStart(3, "0")}-${"y".repeat(60)}`,
      );
      mkdirSync(parent, { recursive: true });
      symlinkSync(dependencyTarget, join(parent, "node_modules"), "dir");
    }

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "argv",
      "--claimed",
      "argv",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${names.at(-1)}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: argv[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain(names[0]);
    expect(tree.stdout).toContain(names.at(-1) ?? "");
    expect(tree.stdout).not.toContain("node_modules");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("finalize fails closed when reviewed bytes live only in a dirty initialized submodule", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "subdirty");
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t314-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    git(proj, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "vendor/sub"]);
    git(proj, ["commit", "-qm", "add submodule"]);

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "subdirty", "--base", "main"]);
    const wt = wtPath(proj, "subdirty");
    git(wt, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
    writeFileSync(
      join(wt, "vendor", "sub", "app.ts"),
      "export const answer = 99; // reviewed but not committed in submodule\n",
      "utf-8",
    );
    recordReview(wt, "code-generation", REVIEWER, "subdirty");

    const f = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "subdirty",
      "--claimed",
      "subdirty",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('vendor/sub/app.ts')"`,
    ]);
    expect(f.rc).toBe(2);
    const row = JSON.parse(f.out).units.find((u: { unit: string }) => u.unit === "subdirty");
    expect(row?.detail).toContain("cannot bind dirty initialized submodule vendor/sub");
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: subdirty/,
    );
    const refs = spawnSync("git", ["-C", proj, "for-each-ref", reviewedSourceRefPrefix(fixtureIntentId8(proj), "subdirty")], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(refs.status).toBe(0);
    expect(refs.stdout.trim()).toBe("");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("review request fails closed when source is ignored inside an initialized submodule", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-submodule-ignored-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    writeFileSync(join(origin, ".gitignore"), "ignored-source.ts\n");
    git(origin, ["add", ".gitignore"]);
    git(origin, ["commit", "-qm", "ignore application source"]);
    git(proj, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "vendor/sub"]);
    git(proj, ["commit", "-qm", "add ignored-source submodule"]);

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "subignored", "--base", "main"]);
    const wt = wtPath(proj, "subignored");
    git(wt, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
    writeFileSync(
      join(wt, "vendor", "sub", "ignored-source.ts"),
      "export const ignored = 'reviewed but not in gitlink';\n",
    );
    expect(() =>
      recordReview(wt, "code-generation", REVIEWER, "subignored")
    ).toThrow("ignored by Git");
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: subignored/,
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("ignored dependency cache inside an initialized submodule does not block finalize", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-submodule-cache-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
    git(origin, ["add", ".gitignore"]);
    git(origin, ["commit", "-qm", "ignore dependency cache"]);
    git(proj, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "vendor/sub"]);
    git(proj, ["commit", "-qm", "add dependency-cache submodule"]);

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "subcache", "--base", "main"]);
    const wt = wtPath(proj, "subcache");
    git(wt, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
    mkdirSync(join(wt, "vendor", "sub", "node_modules", "pkg"), {
      recursive: true,
    });
    writeFileSync(
      join(wt, "vendor", "sub", "node_modules", "pkg", "cache.js"),
      "module.exports = 'cache';\n",
    );
    recordReview(wt, "code-generation", REVIEWER, "subcache");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "subcache",
      "--claimed",
      "subcache",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('vendor/sub/node_modules/pkg/cache.js')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("nested initialized submodule ignored source blocks review recursively", () => {
    const proj = makeFixture();
    addNestedSubmodule(proj, "ignored-source.ts\n");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "nestedignored", "--base", "main"]);
    const wt = wtPath(proj, "nestedignored");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const nested = join(wt, "vendor", "outer", "vendor", "nested");
    writeFileSync(
      join(nested, "ignored-source.ts"),
      "export const nestedIgnored = 'reviewed but not in nested gitlink';\n",
    );
    expect(() =>
      recordReview(wt, "code-generation", REVIEWER, "nestedignored")
    ).toThrow("ignored by Git");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("nested initialized submodule ignored dependency cache remains allowed", () => {
    const proj = makeFixture();
    addNestedSubmodule(proj, "node_modules/\n");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "nestedcache", "--base", "main"]);
    const wt = wtPath(proj, "nestedcache");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const cache = join(
      wt,
      "vendor",
      "outer",
      "vendor",
      "nested",
      "node_modules",
      "pkg",
    );
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "cache.js"), "module.exports = 'nested cache';\n");
    recordReview(wt, "code-generation", REVIEWER, "nestedcache");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "nestedcache",
      "--claimed",
      "nestedcache",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('vendor/outer/vendor/nested/node_modules/pkg/cache.js')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("ignored embedded Git checkout source is shaped as a gitlink and rejected when dirty", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "embeddedignored", "--base", "main"]);
    const wt = wtPath(proj, "embeddedignored");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}embedded/\n`,
    );
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["embedded"] })}\n`,
    );
    const embedded = join(wt, "embedded");
    mkdirSync(embedded);
    git(embedded, ["init", "-q"]);
    git(embedded, ["config", "user.email", "t@test"]);
    git(embedded, ["config", "user.name", "t"]);
    writeFileSync(join(embedded, "app.ts"), "export const embedded = true;\n");
    writeFileSync(join(embedded, ".gitignore"), "ignored-source.ts\n");
    git(embedded, ["add", "-A"]);
    git(embedded, ["commit", "-qm", "embedded source"]);
    writeFileSync(
      join(embedded, "ignored-source.ts"),
      "export const ignored = 'reviewed but not in gitlink';\n",
    );
    recordReview(wt, "code-generation", REVIEWER, "embeddedignored");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "embeddedignored",
      "--claimed",
      "embeddedignored",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('embedded/ignored-source.ts')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "embeddedignored",
    );
    expect(row?.detail).toContain("embedded");
    expect(row?.detail).toContain("ignored application source");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("ignored clean embedded Git checkout is rejected without tracked submodule metadata", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "embeddedcache", "--base", "main"]);
    const wt = wtPath(proj, "embeddedcache");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}embedded/\n`,
    );
    writeFileSync(
      join(wt, ".aidlc-source-paths.json"),
      `${JSON.stringify({ version: 1, paths: ["embedded"] })}\n`,
    );
    const embedded = join(wt, "embedded");
    mkdirSync(embedded);
    git(embedded, ["init", "-q"]);
    git(embedded, ["config", "user.email", "t@test"]);
    git(embedded, ["config", "user.name", "t"]);
    writeFileSync(join(embedded, "app.ts"), "export const embedded = true;\n");
    writeFileSync(join(embedded, ".gitignore"), "node_modules/\n");
    git(embedded, ["add", "-A"]);
    git(embedded, ["commit", "-qm", "embedded source"]);
    mkdirSync(join(embedded, "node_modules", "pkg"), { recursive: true });
    writeFileSync(
      join(embedded, "node_modules", "pkg", "cache.js"),
      "module.exports = 'cache';\n",
    );
    recordReview(wt, "code-generation", REVIEWER, "embeddedcache");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "embeddedcache",
      "--claimed",
      "embeddedcache",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('embedded/node_modules/pkg/cache.js')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "embeddedcache",
    );
    expect(row?.detail).toContain("not a tracked submodule");
    expect(row?.detail).toContain("git submodule add");
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: embeddedcache/,
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("unignored bare embedded Git checkout is rejected despite git add discovering its gitlink", () => {
    const proj = makeFixture();
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "embeddedbare", "--base", "main"]);
    const wt = wtPath(proj, "embeddedbare");
    const embedded = join(wt, "embedded");
    mkdirSync(embedded);
    git(embedded, ["init", "-q"]);
    git(embedded, ["config", "user.email", "t@test"]);
    git(embedded, ["config", "user.name", "t"]);
    writeFileSync(join(embedded, "app.ts"), "export const embedded = true;\n");
    git(embedded, ["add", "-A"]);
    git(embedded, ["commit", "-qm", "embedded source"]);
    recordReview(wt, "code-generation", REVIEWER, "embeddedbare");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "embeddedbare",
      "--claimed",
      "embeddedbare",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('embedded/app.ts')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "embeddedbare",
    );
    expect(row?.detail).toContain("not a tracked submodule");
    expect(row?.detail).toContain("git submodule add");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new-submodule recovery proof cap is shared across claimed units", () => {
    const proj = makeFixture();
    const units = ["proof-a", "proof-b"];
    seedBoltDag(proj, units);
    const origins = units.map((unit) => {
      const origin = mkdtempSync(
        join(tmpdir(), `aidlc-t304-${unit}-origin-`),
      );
      extraDirs.push(origin);
      seedGitRepo(origin);
      return origin;
    });
    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      units.join(","),
      "--base",
      "main",
    ]);
    for (let index = 0; index < units.length; index++) {
      const unit = units[index];
      const wt = wtPath(proj, unit);
      git(wt, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        origins[index],
        "declared",
      ]);
      recordReview(wt, "code-generation", REVIEWER, unit);
    }

    const finalized = runSwarm(
      proj,
      [
        "finalize",
        "--batch",
        "1",
        "--units",
        units.join(","),
        "--claimed",
        units.join(","),
        "--check-cmd",
        `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
      ],
      { AIDLC_TEST_NEW_GITLINK_RECOVERY_PROOF_CAP: "1" },
    );
    expect(finalized.rc).toBe(2);
    const result = JSON.parse(finalized.out) as {
      units: Array<{ detail?: string; status: string; unit: string }>;
    };
    expect(result.units.find((row) => row.unit === "proof-a")?.status).toBe(
      "converged",
    );
    expect(
      result.units.find((row) => row.unit === "proof-b")?.detail,
    ).toContain("recovery proof cap exceeded (1 per finalize)");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new-submodule recovery obeys the remaining aggregate deadline", async () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "proof-deadline");
    const origin = mkdtempSync(
      join(tmpdir(), "aidlc-t304-proof-deadline-origin-"),
    );
    const remoteDir = mkdtempSync(
      join(tmpdir(), "aidlc-t304-proof-deadline-remote-"),
    );
    extraDirs.push(origin, remoteDir);
    seedGitRepo(origin);
    const ready = join(remoteDir, "ready.json");
    const delay = join(remoteDir, "delay");
    const trace = join(remoteDir, "requests.ndjson");
    const serverScript = join(remoteDir, "remote.ts");
    // A separate process must serve the remote: runSwarm uses spawnSync, which
    // would otherwise block this test's event loop and manufacture the stall.
    // The advertisement comes from real Git. A successful control ls-remote
    // proves that the protocol works before only its response is delayed.
    writeFileSync(
      serverScript,
      `
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
const ready = ${JSON.stringify(ready)};
const delay = ${JSON.stringify(delay)};
const trace = ${JSON.stringify(trace)};
const log = (event) => appendFileSync(trace, JSON.stringify({ at: Date.now(), ...event }) + "\\n");
const advertised = Bun.spawnSync(
  ["git", "upload-pack", "--stateless-rpc", "--advertise-refs", ${JSON.stringify(origin)}],
  { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_PROTOCOL: "version=0" }, timeout: ${remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)} },
);
if (advertised.exitCode !== 0) throw new Error(advertised.stderr.toString());
const service = Buffer.from("# service=git-upload-pack\\n");
const body = Buffer.concat([
  Buffer.from((service.length + 4).toString(16).padStart(4, "0")),
  service, Buffer.from("0000"), advertised.stdout,
]);
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/repo.git/info/refs" ||
        url.searchParams.get("service") !== "git-upload-pack") {
      log({ event: "unexpected-request", method: request.method, path: url.pathname });
      return new Response("not found", { status: 404 });
    }
    const delayed = existsSync(delay);
    log({ event: "advertisement-request", delayed });
    request.signal.addEventListener("abort", () => log({ event: "request-aborted", delayed }), { once: true });
    if (delayed) await Bun.sleep(1000);
    log({ event: "advertisement-response", delayed, aborted: request.signal.aborted });
    return new Response(body, {
      headers: { "Content-Type": "application/x-git-upload-pack-advertisement", "Cache-Control": "no-cache" },
    });
  },
});
writeFileSync(ready + ".new", JSON.stringify({ url: "http://127.0.0.1:" + server.port + "/repo.git" }));
renameSync(ready + ".new", ready);
process.stdin.resume();
process.stdin.on("end", () => server.stop(true));
`,
    );
    const remote = Bun.spawn([BUN, serverScript], {
      stdin: "pipe", stdout: "ignore", stderr: "pipe",
    });
    const remoteStderr = new Response(remote.stderr).text();
    // The server can still be appending when this reads (the delayed request
    // logs after finalize returns), so parse only newline-terminated lines.
    const requests = (): Array<{ event: string; delayed?: boolean }> => {
      if (!existsSync(trace)) return [];
      const text = readFileSync(trace, "utf-8");
      return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    };
    const failures: unknown[] = [];
    try {
      const startupDeadline = Date.now() + remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)!;
      while (!existsSync(ready) && remote.exitCode === null && Date.now() < startupDeadline) {
        await Bun.sleep(20);
      }
      expect(existsSync(ready), remote.exitCode === null
        ? "loopback Git server did not become ready"
        : await remoteStderr).toBe(true);
      const endpoint = (JSON.parse(readFileSync(ready, "utf-8")) as { url: string }).url;
      const prepared = runSwarm(proj, [
        "prepare",
        "--batch",
        "1",
        "--units",
        "proof-deadline",
        "--base",
        "main",
      ]);
      expect(prepared.rc, prepared.diagnostic).toBe(0);
      const wt = wtPath(proj, "proof-deadline");
      git(wt, [
        "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "declared",
      ]);
      // Clone from the local origin, then record the real recovery URL before
      // review. The delay marker lives outside both source trees.
      git(wt, ["config", "-f", ".gitmodules", "submodule.declared.url", endpoint]);
      git(wt, ["submodule", "sync", "--", "declared"]);
      recordReview(wt, "code-generation", REVIEWER, "proof-deadline");
      const head = spawnSync("git", ["-C", origin, "rev-parse", "HEAD"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
      expect(head.status, head.stderr).toBe(0);
      const remoteEnv = {
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "file:http",
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
      };
      const controlStartedNs = process.hrtime.bigint();
      const controlWallStartedMs = Date.now();
      const control = spawnSync(
        "git", ["ls-remote", endpoint, "HEAD", "refs/heads/*", "refs/tags/*"],
        { cwd: proj, env: { ...process.env, ...remoteEnv }, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) },
      );
      const controlError = control.error as NodeJS.ErrnoException | undefined;
      appendFileSync(trace, `${JSON.stringify({
        at: Date.now(),
        event: "control-result",
        elapsedMs: Number(process.hrtime.bigint() - controlStartedNs) / 1_000_000,
        wallElapsedMs: Date.now() - controlWallStartedMs,
        status: control.status,
        signal: control.signal,
        error: controlError ? { code: controlError.code, message: controlError.message } : null,
        stderr: control.stderr,
      })}\n`);
      expect(control.status, `${control.stdout}${control.stderr}${control.error ?? ""}`).toBe(0);
      expect(control.stdout).toContain(`${head.stdout.trim()}\tHEAD`);
      expect(requests().some((row) => row.event === "advertisement-response" && row.delayed === false)).toBe(true);

      writeFileSync(delay, "delay ref advertisement by 1000ms\n");
      const started = process.hrtime.bigint();
      const wallStartedMs = Date.now();
      const finalized = runSwarm(
        proj,
        [
          "finalize", "--batch", "1", "--units", "proof-deadline", "--claimed", "proof-deadline",
          // Native Git reads the same file without quoting a Bun executable
          // path through cmd.exe. hash-object without -w does not write objects.
          "--check-cmd", "git -C declared hash-object -- app.ts",
        ],
        {
          ...remoteEnv,
          AIDLC_TEST_NEW_GITLINK_RECOVERY_BUDGET_MS: "100",
          AIDLC_TEST_NEW_GITLINK_RECOVERY_COMMAND_TIMEOUT_MS: "1000",
          AIDLC_TEST_NEW_GITLINK_RECOVERY_TRACE: "1",
        },
      );
      const elapsed = Number(process.hrtime.bigint() - started) / 1_000_000;
      const recoveryAttempts: Array<{
        operation: string; attempt: number; attempts: number;
        timeoutMs: number; remainingBeforeMs: number; remainingAfterMs: number;
        commandRemainingBeforeMs: number; commandRemainingAfterMs: number;
        deadlineExceeded: boolean; commandDeadlineExceeded: boolean;
      }> = [];
      for (const line of finalized.stderr.split(/\r?\n/)) {
        const prefix = "AIDLC_RECOVERY_COMMAND ";
        if (!line.startsWith(prefix)) continue;
        const command = JSON.parse(line.slice(prefix.length));
        recoveryAttempts.push(command);
        appendFileSync(trace, `${JSON.stringify({
          at: Date.now(), event: "recovery-command", ...command,
        })}\n`);
      }
      appendFileSync(trace, `${JSON.stringify({
        at: Date.now(), event: "finalize-result", elapsed,
        wallElapsedMs: Date.now() - wallStartedMs, rc: finalized.rc,
      })}\n`);
      const observed = requests();
      const diagnostic = `${finalized.diagnostic}\nloopback Git requests: ${JSON.stringify(observed)}`;
      // The recovery trace below proves cumulative deadline consumption directly;
      // native startup is bounded independently by the shared case/operation ceilings.
      expect(finalized.rc, diagnostic).toBe(2);
      const row = (
        JSON.parse(finalized.out) as {
          units: Array<{ detail?: string; unit: string }>;
        }
      ).units.find((unit) => unit.unit === "proof-deadline");
      expect(row?.detail, diagnostic).toContain(
        "recovery deadline exceeded (100ms cumulative per finalize)",
      );
      expect(
        observed.some((row) => row.event === "advertisement-request" && row.delayed === true),
        "the recovery deadline must be exercised by the delayed remote, not by unrelated startup latency",
      ).toBe(true);
      expect(recoveryAttempts.length, diagnostic).toBeGreaterThan(0);
      expect(recoveryAttempts.length, diagnostic).toBeLessThanOrEqual(2);
      for (const [index, attempt] of recoveryAttempts.entries()) {
        expect(attempt.operation, diagnostic).toBe("ls-remote");
        expect(attempt.attempt, diagnostic).toBe(index + 1);
        expect(attempt.attempts, diagnostic).toBe(recoveryAttempts.length);
        expect(attempt.timeoutMs, diagnostic).toBeLessThanOrEqual(
          Math.ceil(Math.min(attempt.remainingBeforeMs, attempt.commandRemainingBeforeMs)),
        );
        expect(attempt.deadlineExceeded, diagnostic).toBe(attempt.remainingAfterMs <= 0);
        expect(attempt.commandDeadlineExceeded, diagnostic).toBe(attempt.commandRemainingAfterMs <= 0);
      }
    } catch (error) {
      failures.push(error);
    }
    // Always stop the server after the case, retaining both case and cleanup
    // errors instead of letting a throw in finally replace the first failure.
    // EOF stops the owned server on Windows too; signal handlers alone do not.
    const stopDeadline = setTimeout(() => remote.kill("SIGKILL"), remainingCleanupTimeoutMs(NATIVE_PROCESS_CLEANUP_TIMEOUT_MS));
    try {
      if (remote.exitCode === null) {
        try { await remote.stdin.end(); }
        catch (error) {
          failures.push(error);
          remote.kill("SIGKILL");
        }
      }
      const code = await remote.exited;
      expect(code, await remoteStderr).toBe(0);
    } catch (error) {
      failures.push(error);
    } finally {
      clearTimeout(stopDeadline);
      try {
        if (existsSync(trace) && process.env.AIDLC_TEST_LOG_DIR) {
          writeFileSync(
            join(process.env.AIDLC_TEST_LOG_DIR, `t314-recovery-deadline-${process.pid}.ndjson`),
            readFileSync(trace),
          );
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "recovery deadline fixture and cleanup failures");
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new submodule with gitmodules recovery metadata finalizes normally", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-new-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "newsub", "--base", "main"]);
    const wt = wtPath(proj, "newsub");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    recordReview(wt, "code-generation", REVIEWER, "newsub");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "newsub",
      "--claimed",
      "newsub",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: newsub[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(
      audit,
    )?.[1];
    expect(sourceCommit).toBeDefined();
    const tree = spawnSync(
      "git",
      ["-C", proj, "ls-tree", "-r", "--name-only", sourceCommit ?? ""],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(tree.status).toBe(0);
    expect(tree.stdout).toContain(".gitmodules");
    expect(tree.stdout).toContain("declared");

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "newsub",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    const recovered = spawnSync(
      "git",
      [
        "-C",
        proj,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(recovered.status, `${recovered.stdout}${recovered.stderr}`).toBe(0);
    expect(readFileSync(join(proj, "declared", "app.ts"), "utf-8")).toContain(
      "answer",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new submodule pinned to an older advertised-history commit remains recoverable", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-historic-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    const historicCommit = spawnSync(
      "git",
      ["-C", origin, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    writeFileSync(join(origin, "app.ts"), "export const answer = 43;\n");
    git(origin, ["commit", "-qam", "new tip"]);

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "historicsub", "--base", "main"]);
    const wt = wtPath(proj, "historicsub");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    git(join(wt, "declared"), ["checkout", "-q", historicCommit]);
    git(wt, ["add", "declared"]);
    recordReview(wt, "code-generation", REVIEWER, "historicsub");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "historicsub",
      "--claimed",
      "historicsub",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "historicsub",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    const recovered = spawnSync(
      "git",
      [
        "-C",
        proj,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(recovered.status, `${recovered.stdout}${recovered.stderr}`).toBe(0);
    const recoveredCommit = spawnSync(
      "git",
      ["-C", join(proj, "declared"), "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(recoveredCommit).toBe(historicCommit);
    expect(readFileSync(join(proj, "declared", "app.ts"), "utf-8")).toContain(
      "answer = 42",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new submodule pinned to older history remains recoverable after remote advancement", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-advanced-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    const historicCommit = spawnSync(
      "git",
      ["-C", origin, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    writeFileSync(join(origin, "app.ts"), "export const answer = 43;\n");
    git(origin, ["commit", "-qam", "tip before clone"]);

    runSwarm(proj, ["prepare", "--batch", "1", "--units", "advancedsub", "--base", "main"]);
    const wt = wtPath(proj, "advancedsub");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    git(join(wt, "declared"), ["checkout", "-q", historicCommit]);
    git(wt, ["add", "declared"]);

    writeFileSync(join(origin, "app.ts"), "export const answer = 44;\n");
    git(origin, ["commit", "-qam", "remote advanced"]);
    recordReview(wt, "code-generation", REVIEWER, "advancedsub");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "advancedsub",
      "--claimed",
      "advancedsub",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "advancedsub",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    const recovered = spawnSync(
      "git",
      [
        "-C",
        proj,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(recovered.status, `${recovered.stdout}${recovered.stderr}`).toBe(0);
    const recoveredCommit = spawnSync(
      "git",
      ["-C", join(proj, "declared"), "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(recoveredCommit).toBe(historicCommit);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new submodule remains recoverable after its remote branch is renamed", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-renamed-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    const originalBranch = spawnSync(
      "git",
      ["-C", origin, "branch", "--show-current"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const historicCommit = spawnSync(
      "git",
      ["-C", origin, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    writeFileSync(join(origin, "app.ts"), "export const answer = 43;\n");
    git(origin, ["commit", "-qam", "tip before clone"]);

    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "renamedsub",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "renamedsub");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    git(join(wt, "declared"), ["checkout", "-q", historicCommit]);
    git(wt, ["add", "declared"]);

    git(origin, ["branch", "-m", originalBranch, "recovery-trunk"]);
    for (let i = 0; i < 40; i++) {
      git(origin, ["branch", `published-after-clone-${i}`]);
    }
    recordReview(wt, "code-generation", REVIEWER, "renamedsub");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "renamedsub",
      "--claimed",
      "renamedsub",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const merged = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "renamedsub",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    const recovered = spawnSync(
      "git",
      [
        "-C",
        proj,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(recovered.status, `${recovered.stdout}${recovered.stderr}`).toBe(0);
    const recoveredCommit = spawnSync(
      "git",
      ["-C", join(proj, "declared"), "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(recoveredCommit).toBe(historicCommit);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an exact advertised submodule tip must still be fetchable", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-broken-tip-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    const tip = spawnSync("git", ["-C", origin, "rev-parse", "HEAD"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout.trim();

    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "brokentip",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "brokentip");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    git(wt, ["add", "declared"]);
    recordReview(wt, "code-generation", REVIEWER, "brokentip");

    const tipObject = join(
      origin,
      ".git",
      "objects",
      tip.slice(0, 2),
      tip.slice(2),
    );
    expect(existsSync(tipObject)).toBe(true);
    rmSync(tipObject);
    const advertised = spawnSync(
      "git",
      ["ls-remote", origin, "HEAD", "refs/heads/*"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(advertised.status, `${advertised.stdout}${advertised.stderr}`).toBe(
      0,
    );
    expect(advertised.stdout).toContain(tip);

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "brokentip",
      "--claimed",
      "brokentip",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "brokentip",
    );
    expect(row?.detail).toContain(
      "cannot fetch advertised recovery history",
    );
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: brokentip/,
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("new submodule with an unavailable recovery URL cannot finalize", () => {
    const proj = makeFixture();
    const origin = mkdtempSync(join(tmpdir(), "aidlc-t304-dead-submodule-"));
    extraDirs.push(origin);
    seedGitRepo(origin);
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "deadsub", "--base", "main"]);
    const wt = wtPath(proj, "deadsub");
    git(wt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      origin,
      "declared",
    ]);
    git(wt, [
      "config",
      "-f",
      ".gitmodules",
      "submodule.declared.url",
      `${origin}-missing`,
    ]);
    recordReview(wt, "code-generation", REVIEWER, "deadsub");

    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "deadsub",
      "--claimed",
      "deadsub",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('declared/app.ts')"`,
    ]);
    expect(finalized.rc).toBe(2);
    const row = JSON.parse(finalized.out).units.find(
      (unit: { unit: string }) => unit.unit === "deadsub",
    );
    expect(row?.detail).toContain("recovery endpoint is unavailable");
    expect(readAllAuditShards(proj)).not.toMatch(
      /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Unit name\*\*: deadsub/,
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a finalize-time bypass cannot become fieldless legacy evidence after the switch is unset", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "bypass");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "bypass", "--base", "main"]);
    const wt = wtPath(proj, "bypass");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n", "utf-8");
    git(wt, ["add", "--", "reviewed.ts"]);
    git(wt, ["commit", "-qm", "reviewed source"]);
    recordReview(wt, "code-generation", REVIEWER, "bypass");

    const finalized = runSwarm(
      proj,
      [
        "finalize",
        "--batch",
        "1",
        "--units",
        "bypass",
        "--claimed",
        "bypass",
        "--check-cmd",
        `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
      ],
      { AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
    );
    expect(finalized.rc).toBe(0);
    const convergence = readAllAuditShards(proj).split("## Swarm Unit Converged").at(-1) ?? "";
    expect(convergence).toContain("**Unit name**: bypass");
    expect(convergence).toContain("**Source Freshness Bypass**: true");
    expect(convergence).not.toContain("**Source Commit**:");

    writeFileSync(join(wt, "unreviewed.ts"), "export const unreviewed = true;\n", "utf-8");
    git(wt, ["add", "--", "unreviewed.ts"]);
    git(wt, ["commit", "-qm", "unreviewed branch advance"]);
    const before = spawnSync("git", ["-C", proj, "rev-parse", "HEAD"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" }).stdout.trim();
    const mergeEnv = { ...process.env };
    delete mergeEnv.AIDLC_SKIP_SOURCE_FRESHNESS;
    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "bypass", "--target", "main",
      "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8", env: mergeEnv });
    expect(merge.status).not.toBe(0);
    const refusal = `${merge.stdout}${merge.stderr}`;
    expect(refusal).toContain("finalized with source freshness bypassed");
    expect(refusal).toContain("AIDLC_SKIP_SOURCE_FRESHNESS=1");
    expect(refusal).toContain("engine worktree discard --slug bypass");
    expect(refusal).not.toContain("re-run review and finalize with source freshness enabled");
    const after = spawnSync("git", ["-C", proj, "rev-parse", "HEAD"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" }).stdout.trim();
    expect(after).toBe(before);
    expect(existsSync(join(proj, "reviewed.ts"))).toBe(false);
    expect(existsSync(join(proj, "unreviewed.ts"))).toBe(false);

    const discarded = spawnSync(BUN, [
      WORKTREE_TOOL, "discard", "--slug", "bypass", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(discarded.status).toBe(0);

    expect(runSwarm(proj, ["prepare", "--batch", "2", "--units", "bypass", "--base", "main"]).rc).toBe(0);
    const redoneWt = wtPath(proj, "bypass");
    writeFileSync(join(redoneWt, "reviewed.ts"), "export const reviewed = 'redone';\n", "utf-8");
    git(redoneWt, ["add", "--", "reviewed.ts"]);
    git(redoneWt, ["commit", "-qm", "redo reviewed source"]);
    recordReview(redoneWt, "code-generation", REVIEWER, "bypass");
    const rebound = runSwarm(proj, [
      "finalize", "--batch", "2", "--units", "bypass", "--claimed", "bypass",
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(rebound.rc).toBe(0);
    const newestConvergence = readAllAuditShards(proj).split("## Swarm Unit Converged").at(-1) ?? "";
    expect(newestConvergence).toContain("**Source Commit**:");
    expect(newestConvergence).not.toContain("**Source Freshness Bypass**: true");

    const reboundMerge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "bypass", "--target", "main",
      "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8", env: mergeEnv });
    expect(reboundMerge.status).toBe(0);
    expect(readFileSync(join(proj, "reviewed.ts"), "utf-8")).toContain("redone");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a bypassed convergence merges when the source merge repeats the switch", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "bypass-switch");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "bypass-switch", "--base", "main"]);
    const wt = wtPath(proj, "bypass-switch");
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n", "utf-8");
    git(wt, ["add", "--", "reviewed.ts"]);
    git(wt, ["commit", "-qm", "reviewed source"]);
    recordReview(wt, "code-generation", REVIEWER, "bypass-switch");

    const finalized = runSwarm(
      proj,
      [
        "finalize",
        "--batch",
        "1",
        "--units",
        "bypass-switch",
        "--claimed",
        "bypass-switch",
        "--check-cmd",
        `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
      ],
      { AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
    );
    expect(finalized.rc).toBe(0);
    const convergence = readAllAuditShards(proj).split("## Swarm Unit Converged").at(-1) ?? "";
    expect(convergence).toContain("**Source Freshness Bypass**: true");

    writeFileSync(join(wt, "after-finalize.ts"), "export const afterFinalize = true;\n", "utf-8");
    git(wt, ["add", "--", "after-finalize.ts"]);
    git(wt, ["commit", "-qm", "source advanced under explicit bypass"]);
    const refused = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "bypass-switch", "--target", "main",
      "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain(
      "retry this merge with AIDLC_SKIP_SOURCE_FRESHNESS=1",
    );
    expect(existsSync(wt)).toBe(true);

    const merge = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "bypass-switch",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        encoding: "utf-8",
        env: { ...process.env, AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
      },
    );
    expect(merge.status, `${merge.stdout}${merge.stderr}`).toBe(0);
    expect(readFileSync(join(proj, "reviewed.ts"), "utf-8")).toContain("reviewed");
    expect(readFileSync(join(proj, "after-finalize.ts"), "utf-8")).toContain("afterFinalize");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("bypass cleanup preserves untracked and ignored application source", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "bypass-dirty");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "bypass-dirty", "--base", "main"]);
    const wt = wtPath(proj, "bypass-dirty");
    writeFileSync(
      join(wt, ".gitignore"),
      `${readFileSync(join(wt, ".gitignore"), "utf-8")}ignored-source.ts\n`,
      "utf-8",
    );
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n", "utf-8");
    git(wt, ["add", "--", ".gitignore", "reviewed.ts"]);
    git(wt, ["commit", "-qm", "reviewed source"]);
    recordReview(wt, "code-generation", REVIEWER, "bypass-dirty");
    const finalized = runSwarm(
      proj,
      [
        "finalize",
        "--batch",
        "1",
        "--units",
        "bypass-dirty",
        "--claimed",
        "bypass-dirty",
        "--check-cmd",
        `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
      ],
      { AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
    );
    expect(finalized.rc).toBe(0);

    writeFileSync(
      join(wt, "uncommitted.ts"),
      "export const uncommitted = 'must survive cleanup';\n",
      "utf-8",
    );
    const merge = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "bypass-dirty",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        encoding: "utf-8",
        env: { ...process.env, AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
      },
    );
    const output = `${merge.stdout}${merge.stderr}`;
    expect(merge.status).not.toBe(0);
    expect(output).toContain("uncommitted or ignored application paths");
    expect(output).not.toContain("[merge-succeeded:");
    expect(existsSync(wt)).toBe(true);
    expect(readFileSync(join(wt, "uncommitted.ts"), "utf-8")).toContain("must survive cleanup");
    expect(existsSync(join(proj, "reviewed.ts"))).toBe(false);
    expect(existsSync(join(proj, "uncommitted.ts"))).toBe(false);

    rmSync(join(wt, "uncommitted.ts"));
    writeFileSync(
      join(wt, "ignored-source.ts"),
      "export const ignored = 'must also survive cleanup';\n",
      "utf-8",
    );
    const ignoredMerge = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "bypass-dirty",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        encoding: "utf-8",
        env: { ...process.env, AIDLC_SKIP_SOURCE_FRESHNESS: "1" },
      },
    );
    const ignoredOutput = `${ignoredMerge.stdout}${ignoredMerge.stderr}`;
    expect(ignoredMerge.status).not.toBe(0);
    expect(ignoredOutput).toContain("uncommitted or ignored application paths");
    expect(ignoredOutput).not.toContain("[merge-succeeded:");
    expect(existsSync(wt)).toBe(true);
    expect(readFileSync(join(wt, "ignored-source.ts"), "utf-8")).toContain(
      "must also survive cleanup",
    );
    expect(existsSync(join(proj, "ignored-source.ts"))).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a tracked symlink matched by a broad clean filter stays a symlink through finalize and merge", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "link");
    git(proj, ["config", "core.symlinks", "true"]);
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "link", "--base", "main"]);
    const wt = wtPath(proj, "link");
    git(wt, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(wt, ".gitattributes"), "* filter=tidy\n", "utf-8");
    writeFileSync(join(wt, "target.txt"), "reviewed target\n", "utf-8");
    symlinkSync("target.txt", join(wt, "link.txt"), "file");
    git(wt, ["add", "--", ".gitattributes", "target.txt", "link.txt"]);
    git(wt, ["commit", "-qm", "tracked filtered symlink"]);
    recordReview(wt, "code-generation", REVIEWER, "link");

    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", "link", "--claimed", "link",
      "--check-cmd", `"${process.execPath}" -e "require('fs').lstatSync('link.txt').isSymbolicLink()||process.exit(1)"`,
    ]);
    expect(finalized.rc).toBe(0);
    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "link", "--target", "main",
      "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    if (merge.status !== 0) {
      throw new Error(`filtered symlink merge failed: ${merge.stdout ?? ""}${merge.stderr ?? ""}`);
    }
    expect(lstatSync(join(proj, "link.txt")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(proj, "link.txt"))).toBe("target.txt");
    expect(readFileSync(join(proj, "target.txt"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("reviewed target\n");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a configured checkout filter does not refuse the landing", () => {
    const proj = makeFixture();
    const external = mkdtempSync(join(tmpdir(), "aidlc-t314-smudge-merge-"));
    extraDirs.push(external);
    const script = join(external, "smudge.mjs");
    const payload = join(external, "payload.txt");
    writeFileSync(
      script,
      [
        'import { readFileSync } from "node:fs";',
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  process.stdout.write(readFileSync(process.argv.at(-1)));",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(payload, "REVIEWED\n");

    ensureDagUnit(proj, "smudge");
    runSwarm(proj, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "smudge",
      "--base",
      "main",
    ]);
    const wt = wtPath(proj, "smudge");
    git(wt, [
      "config",
      "filter.mutable.smudge",
      `"${process.execPath}" "${script}" "${payload}"`,
    ]);
    writeFileSync(join(wt, ".gitattributes"), "smudged.ts filter=mutable\n");
    writeFileSync(join(wt, "smudged.ts"), "REVIEWED\n");
    recordReview(wt, "code-generation", REVIEWER, "smudge");
    const finalized = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "smudge",
      "--claimed",
      "smudge",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('smudged.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    writeFileSync(payload, "UNREVIEWED\n");
    const beforeHead = spawnSync(
      "git",
      ["-C", proj, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const merge = spawnSync(
      BUN,
      [
        WORKTREE_TOOL,
        "merge",
        "--slug",
        "smudge",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        proj,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    const output = `${merge.stdout}${merge.stderr}`;
    // The filter is the person's own git: the landing is never refused for it.
    expect(merge.status, output).toBe(0);
    expect(output).not.toContain("checkout-filter configuration");
    expect(output).not.toContain("[merge-succeeded:");
    expect(readAllAuditShards(proj)).toContain(
      "**Event**: SWARM_SOURCE_MERGED",
    );
    const afterHead = spawnSync(
      "git",
      ["-C", proj, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(afterHead).not.toBe(beforeHead);
    expect(existsSync(join(proj, "smudged.ts"))).toBe(true);
    expect(existsSync(wt)).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("finalize merges a claimed unit whose worktree source is unchanged since its terminal review", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "bar");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "bar", "--base", "main"]);
    const wt = wtPath(proj, "bar");
    git(wt, ["config", "filter.tidy.clean", "sed 's/[[:space:]]*$//'"]);
    writeFileSync(join(wt, ".gitattributes"), "bar.ts filter=tidy\n", "utf-8");
    writeFileSync(join(wt, "bar.ts"), "export const bar = 1;   \n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, "bar");
    const f = runSwarm(proj, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "bar",
      "--claimed",
      "bar",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('bar.ts')"`,
    ]);
    expect(f.rc).toBe(0);
    expect(JSON.parse(f.out).converged).toBe(1);
    const audit = readAllAuditShards(proj);
    const reviewFp = /\*\*Event\*\*: REVIEW_COMPLETED[\s\S]*?\*\*Source Fingerprint\*\*: ([0-9a-f]+)/.exec(audit)?.[1];
    const convergedFp = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Source Fingerprint\*\*: ([0-9a-f]+)/.exec(audit)?.[1];
    expect(convergedFp).toBe(reviewFp);
    expect(audit).toMatch(/\*\*Source Commit\*\*: [0-9a-f]{40}/);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(audit)?.[1];
    if (!sourceCommit) throw new Error("convergence row did not carry Source Commit");
    const retainedRef = `${reviewedSourceRefPrefix(fixtureIntentId8(proj), "bar")}${sourceCommit}`;
    const retained = spawnSync("git", ["-C", proj, "rev-parse", "--verify", retainedRef], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(retained.status).toBe(0);
    expect(retained.stdout.trim()).toBe(sourceCommit);

    // commit-tree objects without a ref are pruned. The private per-commit ref
    // must keep this delayed merge target alive through an aggressive GC.
    git(proj, ["reflog", "expire", "--expire=now", "--all"]);
    git(proj, ["gc", "--prune=now"]);
    const afterGc = spawnSync("git", ["-C", proj, "cat-file", "-e", `${sourceCommit}^{commit}`], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(afterGc.status).toBe(0);

    // Make another intent active with a hostile same-unit row. `--intent`
    // must select the requested audit rather than silently reading this cursor.
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const originalIntent = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const decoyAudit = join(intents, "decoy-intent", "audit");
    mkdirSync(decoyAudit, { recursive: true });
    writeFileSync(
      join(decoyAudit, "decoy.md"),
      [
        "## Swarm Unit Converged",
        "**Timestamp**: 2099-01-01T00:00:00.000Z",
        "**Event**: SWARM_UNIT_CONVERGED",
        "**Unit name**: bar",
        "**Source Fingerprint**: unbindable",
        "",
        "---",
        "",
      ].join("\n"),
    );
    writeFileSync(join(intents, "active-intent"), "decoy-intent\n", "utf-8");

    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "bar", "--target", "main",
      "--strategy", "squash", "--intent", originalIntent, "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(merge.status).toBe(0);
    expect(readFileSync(join(proj, "bar.ts"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("export const bar = 1;   \n");
    const afterMerge = spawnSync("git", ["-C", proj, "show-ref", "--verify", "--quiet", retainedRef], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(afterMerge.status).toBe(1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an explicit intent binds a normalized legacy Unit to that intent's convergence", () => {
    const proj = makeFixture();
    const unit = "2fa";
    const slug = boltSlugForUnit(unit);
    seedBoltDag(proj, [unit]);

    const prepared = runSwarm(proj, [
      "prepare", "--batch", "1", "--units", unit, "--base", "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);
    const wt = wtPath(proj, slug);
    writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, unit);
    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", unit, "--claimed", unit,
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    writeFileSync(join(wt, "unreviewed.ts"), "export const unreviewed = true;\n", "utf-8");
    git(wt, ["add", "--", "reviewed.ts", "unreviewed.ts"]);
    git(wt, ["commit", "-qm", "source advanced after convergence"]);

    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const originalIntent = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const decoyIntent = join(intents, "decoy-intent");
    mkdirSync(decoyIntent, { recursive: true });
    writeFileSync(
      join(decoyIntent, "aidlc-state.md"),
      readFileSync(join(intents, originalIntent, "aidlc-state.md"), "utf-8"),
      "utf-8",
    );
    writeFileSync(join(intents, "active-intent"), "decoy-intent\n", "utf-8");

    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", slug, "--target", "main",
      "--strategy", "squash", "--intent", originalIntent, "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    const output = `${merge.stdout}${merge.stderr}`;
    expect(merge.status).not.toBe(0);
    expect(output).toContain("source-fingerprint mismatch");
    expect(output).not.toContain("[merge-succeeded:");
    expect(existsSync(join(proj, "reviewed.ts"))).toBe(false);
    expect(existsSync(join(proj, "unreviewed.ts"))).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("discard removes the retained reviewed-source refs for that Bolt", () => {
    const proj = makeFixture();
    ensureDagUnit(proj, "drop");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "drop", "--base", "main"]);
    const wt = wtPath(proj, "drop");
    writeFileSync(join(wt, "drop.ts"), "export const drop = true;\n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, "drop");
    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", "drop", "--claimed", "drop",
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('drop.ts')"`,
    ]);
    expect(finalized.rc).toBe(0);
    const audit = readAllAuditShards(proj);
    const sourceCommit = /\*\*Event\*\*: SWARM_UNIT_CONVERGED[\s\S]*?\*\*Source Commit\*\*: ([0-9a-f]{40})/.exec(audit)?.[1];
    if (!sourceCommit) throw new Error("convergence row did not carry Source Commit");
    const retainedRef = `${reviewedSourceRefPrefix(fixtureIntentId8(proj), "drop")}${sourceCommit}`;
    expect(spawnSync("git", ["-C", proj, "show-ref", "--verify", "--quiet", retainedRef], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) }).status).toBe(0);

    const discarded = spawnSync(BUN, [
      WORKTREE_TOOL, "discard", "--slug", "drop", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(discarded.status).toBe(0);
    expect(spawnSync("git", ["-C", proj, "show-ref", "--verify", "--quiet", retainedRef], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) }).status).toBe(1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Guard Policy off: the person's own edits during the build are kept, never
  // a stop; under strict the refusal names a step that works.
  function setPolicy(proj: string, line: string): void {
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, `- **Guard Policy**: ${line}`));
  }

  // The unit is built, checked and finalized; the person then edits the main
  // checkout before the reviewed source merges into it.
  function finalizeKeptUnit(proj: string): void {
    ensureDagUnit(proj, "kept");
    runSwarm(proj, ["prepare", "--batch", "1", "--units", "kept", "--base", "main"]);
    const wt = wtPath(proj, "kept");
    writeFileSync(join(wt, "kept.ts"), "export const kept = 1;\n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, "kept");
    const f = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", "kept", "--claimed", "kept",
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('kept.ts')"`,
    ]);
    expect(f.rc, f.diagnostic).toBe(0);
  }

  function mergeKept(proj: string) {
    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", "kept", "--target", "main", "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    return { status: merge.status, out: `${merge.stdout}${merge.stderr}`, stderr: merge.stderr };
  }

  test("with Guard Policy off or relaxed, an edit to the main checkout during the build is kept and the unit merges", () => {
    for (const policy of ["off (set by you)", "relaxed (set by you)"]) {
      const proj = makeFixture();
      setPolicy(proj, policy);
      finalizeKeptUnit(proj);
      writeFileSync(join(proj, "notes.ts"), "export const notes = 1;\n", "utf-8");
      const merged = mergeKept(proj);
      expect(merged.status, merged.out).toBe(0);
      expect(merged.stderr).toContain("note: You changed notes.ts during the build; kept them and merged unit kept.");
      expect(readAllAuditShards(proj)).toMatch(/\*\*Event\*\*: CHANGE_ACCEPTED[\s\S]*?\*\*Checkpoint\*\*: swarm-batch/);
      expect(currentSwarmSourceMergeChain(proj, "code-generation").state).toBe("ready");
      expect(readFileSync(join(proj, "notes.ts"), "utf-8")).toBe("export const notes = 1;\n");
      expect(readFileSync(join(proj, "kept.ts"), "utf-8")).toBe("export const kept = 1;\n");
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, an edit to the main checkout stops the merge with a step that works", () => {
    const proj = makeFixture();
    finalizeKeptUnit(proj);
    writeFileSync(join(proj, "notes.ts"), "export const notes = 1;\n", "utf-8");
    const refused = mergeKept(proj);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("the main checkout source changed since the stage-entry baseline (notes.ts)");
    // The edit is the person's: the line never has the agent undo it.
    expect(refused.out).toContain("Those are the person's own changes, so they decide: keep them");
    expect(refused.out).toContain("or undo them themselves; then run the merge again");
    expect(refused.out).not.toContain("Undo those changes");
    rmSync(join(proj, "notes.ts"));
    const retry = mergeKept(proj);
    expect(retry.status, retry.out).toBe(0);
    expect(currentSwarmSourceMergeChain(proj, "code-generation").state).toBe("ready");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // An AI-DLC update the person takes during the build rewrites AI-DLC's own
  // files in the main checkout (Codex's skill under .agents/skills/). None of
  // them is a Unit's source, so under strict the landing, the next Unit's
  // landing and the stage's completion carry on as if nothing changed.
  function installSkill(proj: string, text: string): void {
    mkdirSync(join(proj, ".agents", "skills", "aidlc"), { recursive: true });
    writeFileSync(join(proj, ".agents", "skills", "aidlc", "SKILL.md"), text, "utf-8");
  }

  function installedProject(): string {
    const proj = makeFixture();
    installSkill(proj, "AI-DLC 1\n");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "install AI-DLC"]);
    restartBaseline(proj);
    return proj;
  }

  function mergeUnit(proj: string, unit: string) {
    const merge = spawnSync(BUN, [
      WORKTREE_TOOL, "merge", "--slug", unit, "--target", "main", "--strategy", "squash", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    return { status: merge.status, out: `${merge.stdout}${merge.stderr}` };
  }

  test("under strict, an AI-DLC update during the build never stops the merge", () => {
    const proj = installedProject();
    finalizeKeptUnit(proj);
    installSkill(proj, "AI-DLC 2\n");
    const merged = mergeUnit(proj, "kept");
    expect(merged.status, merged.out).toBe(0);
    expect(currentSwarmSourceMergeChain(proj, "code-generation").state).toBe("ready");
    expect(readFileSync(join(proj, ".agents", "skills", "aidlc", "SKILL.md"), "utf-8")).toBe("AI-DLC 2\n");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, an AI-DLC update between two Units' merges never stops the second", () => {
    const proj = installedProject();
    const units = ["alpha", "beta"];
    runSwarm(proj, ["prepare", "--batch", "1", "--units", units.join(","), "--base", "main"]);
    for (const unit of units) {
      writeFileSync(join(wtPath(proj, unit), `${unit}.ts`), `export const ${unit} = 1;\n`, "utf-8");
      recordReview(wtPath(proj, unit), "code-generation", REVIEWER, unit);
    }
    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", units.join(","), "--claimed", units.join(","),
      "--check-cmd", `"${process.execPath}" -e "0"`,
    ]);
    expect(finalized.rc, finalized.diagnostic).toBe(0);
    const first = mergeUnit(proj, "alpha");
    expect(first.status, first.out).toBe(0);
    installSkill(proj, "AI-DLC 2\n");
    const second = mergeUnit(proj, "beta");
    expect(second.status, second.out).toBe(0);
    expect(currentSwarmSourceMergeChain(proj, "code-generation").state).toBe("ready");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, an AI-DLC update after the last merge does not stop the stage completing", () => {
    const proj = installedProject();
    finalizeKeptUnit(proj);
    const merged = mergeUnit(proj, "kept");
    expect(merged.status, merged.out).toBe(0);
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8").replace(
      /^- \*\*Construction Autonomy Mode\*\*: .*$/m, "- **Construction Autonomy Mode**: autonomous"));
    installSkill(proj, "AI-DLC 2\n");
    const r = guarded(proj, ["gate-start", "code-generation"]);
    expect(r.out).not.toContain("no longer matches the final reviewed swarm merge");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A file Git ignores and does not track (a dev server's log) is no part of
  // the person's source while the Units are built side by side: the stage
  // completes past it under strict, and relaxed does not say it was kept.
  function ignoringLogs(): string {
    const proj = makeFixture();
    appendFileSync(join(proj, ".gitignore"), "*.log\n");
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "ignore logs"]);
    restartBaseline(proj);
    return proj;
  }

  test("an ignored log written after the last merge does not stop the stage completing, and is not said as kept", () => {
    for (const policy of ["strict", "relaxed (set by you)"]) {
      const proj = ignoringLogs();
      if (policy !== "strict") setPolicy(proj, policy);
      finalizeKeptUnit(proj);
      const merged = mergeUnit(proj, "kept");
      expect(merged.status, merged.out).toBe(0);
      const path = seededStateFile(proj);
      writeFileSync(path, readFileSync(path, "utf-8").replace(
        /^- \*\*Construction Autonomy Mode\*\*: .*$/m, "- **Construction Autonomy Mode**: autonomous"));
      writeFileSync(join(proj, "dev-server.log"), "listening\n", "utf-8");
      const r = guarded(proj, ["gate-start", "code-generation"]);
      expect(r.out, policy).not.toContain("no longer matches the final reviewed swarm merge");
      expect(r.out, policy).not.toContain("Kept them.");
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS * 2);

  test("under strict, the person's own edit beside an AI-DLC update is the only file the merge names", () => {
    const proj = installedProject();
    finalizeKeptUnit(proj);
    installSkill(proj, "AI-DLC 2\n");
    writeFileSync(join(proj, "notes.ts"), "export const notes = 1;\n", "utf-8");
    const refused = mergeUnit(proj, "kept");
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("the main checkout source changed since the stage-entry baseline (notes.ts).");
    rmSync(join(proj, "notes.ts"));
    const retry = mergeUnit(proj, "kept");
    expect(retry.status, retry.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy relaxed, an AI-DLC update alone is not kept as the person's change", () => {
    const proj = installedProject();
    setPolicy(proj, "relaxed (set by you)");
    finalizeKeptUnit(proj);
    installSkill(proj, "AI-DLC 2\n");
    const merged = mergeUnit(proj, "kept");
    expect(merged.status, merged.out).toBe(0);
    expect(merged.out).not.toContain("during the build; kept them");
    expect(readAllAuditShards(proj)).not.toMatch(/\*\*Event\*\*: CHANGE_ACCEPTED\n(?:\*\*[^\n]*\n)*?\*\*Checkpoint\*\*: swarm-batch/);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A landing recorded by an earlier release kept no listing: the next one
  // compares fingerprints as it always did.
  test("a landing recorded without its listing keeps the fingerprint compare for the next Unit", () => {
    const proj = installedProject();
    const units = ["alpha", "beta"];
    runSwarm(proj, ["prepare", "--batch", "1", "--units", units.join(","), "--base", "main"]);
    for (const unit of units) {
      writeFileSync(join(wtPath(proj, unit), `${unit}.ts`), `export const ${unit} = 1;\n`, "utf-8");
      recordReview(wtPath(proj, unit), "code-generation", REVIEWER, unit);
    }
    const finalized = runSwarm(proj, [
      "finalize", "--batch", "1", "--units", units.join(","), "--claimed", units.join(","),
      "--check-cmd", `"${process.execPath}" -e "0"`,
    ]);
    expect(finalized.rc, finalized.diagnostic).toBe(0);
    expect(mergeUnit(proj, "alpha").status).toBe(0);
    expect(readAllAuditShards(proj)).toContain("**Source Listing**: sha256:");
    for (const name of readdirSync(seededAuditDir(proj)).filter((file) => file.endsWith(".md"))) {
      const shard = join(seededAuditDir(proj), name);
      writeFileSync(shard, readFileSync(shard, "utf-8").replace(/^\*\*Source Listing\*\*: .*\r?\n/gm, ""), "utf-8");
    }
    installSkill(proj, "AI-DLC 2\n");
    const second = mergeUnit(proj, "beta");
    expect(second.status).not.toBe(0);
    expect(second.out).toContain("the main checkout source changed after the previous reviewed-source merge");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // After Request Changes the revised Unit's landing starts from the prior
  // attempt's last landing: the person answers at the gate, the Unit is built
  // again, and it is finalized for the new attempt.
  function reviseKeptUnitAfterRequestChanges(proj: string): void {
    finalizeKeptUnit(proj);
    const merged = mergeUnit(proj, "kept");
    expect(merged.status, merged.out).toBe(0);
    const rejected = guarded(proj, ["reject", "code-generation", "--feedback", "Revise the kept unit"]);
    expect(rejected.rc, rejected.out).toBe(0);
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    runSwarm(proj, ["prepare", "--batch", "2", "--units", "kept", "--base", "main"]);
    const wt = wtPath(proj, "kept");
    writeFileSync(join(wt, "kept.ts"), "export const kept = 2;\n", "utf-8");
    recordReview(wt, "code-generation", REVIEWER, "kept");
    const f = runSwarm(proj, [
      "finalize", "--batch", "2", "--units", "kept", "--claimed", "kept",
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('kept.ts')"`,
    ]);
    expect(f.rc, f.diagnostic).toBe(0);
  }

  test("under strict, an AI-DLC update after Request Changes never stops the revised Unit's landing", () => {
    const proj = installedProject();
    reviseKeptUnitAfterRequestChanges(proj);
    installSkill(proj, "AI-DLC 2\n");
    const merged = mergeUnit(proj, "kept");
    expect(merged.out).not.toContain("does not match the prior attempt's final reviewed aggregate");
    expect(merged.status, merged.out).toBe(0);
    expect(readFileSync(join(proj, "kept.ts"), "utf-8")).toBe("export const kept = 2;\n");
    expect(readFileSync(join(proj, ".agents", "skills", "aidlc", "SKILL.md"), "utf-8")).toBe("AI-DLC 2\n");
    expect(readAllAuditShards(proj)).toMatch(/\*\*Event\*\*: GATE_REJECTED\n(?:\*\*[^\n]*\n)*?\*\*Prior Accepted Source Listing\*\*: sha256:/);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, the person's own edit after Request Changes still stops the revised Unit's landing, named", () => {
    const proj = installedProject();
    reviseKeptUnitAfterRequestChanges(proj);
    installSkill(proj, "AI-DLC 2\n");
    writeFileSync(join(proj, "notes.ts"), "export const notes = 1;\n", "utf-8");
    const refused = mergeUnit(proj, "kept");
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("the main checkout source does not match the prior attempt's final reviewed aggregate (notes.ts).");
    rmSync(join(proj, "notes.ts"));
    const retry = mergeUnit(proj, "kept");
    expect(retry.status, retry.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy off, a changed protected test file is said, not refused", () => {
    for (const policy of ["strict", "off"]) {
      const proj = makeFixture();
      if (policy === "off") setPolicy(proj, "off (set by you)");
      ensureDagUnit(proj, "guarded");
      runSwarm(proj, ["prepare", "--batch", "1", "--units", "guarded", "--base", "main"]);
      writeFileSync(join(wtPath(proj, "guarded"), "README.md"), "edited by the worker\n", "utf-8");
      const r = runSwarm(proj, [
        "check", "guarded", "--check-cmd", `"${process.execPath}" -e "0"`, "--test-file", "README.md",
      ]);
      const verdict = JSON.parse(r.out);
      if (policy === "strict") {
        expect(r.rc).toBe(1);
        expect(verdict.tampered).toBe(true);
        expect(verdict.detail).toBe("protected test file was modified");
      } else {
        expect(r.rc, r.diagnostic).toBe(0);
        expect(verdict.tampered).toBe(false);
        expect(verdict.converged).toBe(true);
        expect(verdict.change_notices).toEqual([
          "Unit guarded changed its protected test file README.md; its check passed with that change.",
        ]);
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy off, an edit after the last merge does not stop the stage completing", () => {
    for (const policy of ["strict", "off (set by you)"]) {
      const proj = makeFixture();
      if (policy !== "strict") setPolicy(proj, policy);
      finalizeKeptUnit(proj);
      const merged = mergeKept(proj);
      expect(merged.status, merged.out).toBe(0);
      const path = seededStateFile(proj);
      writeFileSync(path, readFileSync(path, "utf-8").replace(
        /^- \*\*Construction Autonomy Mode\*\*: .*$/m, "- **Construction Autonomy Mode**: autonomous"));
      writeFileSync(join(proj, "notes.ts"), "export const notes = 2;\n", "utf-8");
      const r = guarded(proj, ["gate-start", "code-generation"]);
      if (policy === "strict") {
        expect(r.out).toContain("no longer matches the final reviewed swarm merge");
      } else {
        expect(r.out).not.toContain("no longer matches the final reviewed swarm merge");
        expect(r.out).toContain("Files in the main checkout changed after the last unit was merged. Kept them.");
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The person asked for that edit in the chat: under strict the refusal names
  // the step that records their words, and then the stage completes with it.
  test("under strict, an edit after the last merge the person asked for completes the stage once allowed", () => {
    const chat = { AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: "t314-asked", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    const proj = makeFixture();
    finalizeKeptUnit(proj);
    const merged = mergeKept(proj);
    expect(merged.status, merged.out).toBe(0);
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8").replace(
      /^- \*\*Construction Autonomy Mode\*\*: .*$/m, "- **Construction Autonomy Mode**: autonomous"));
    const said = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8",
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t314-asked", prompt: "also add the notes file" }),
      env: { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
    });
    expect(said.status, said.stderr).toBe(0);
    const asked = [...readAllAuditShards(proj).matchAll(
      /\*\*Event\*\*: HUMAN_TURN\n(?:\*\*[^\n]*\n)*?\*\*Message Id\*\*: ([0-9a-f]{8})/g)].at(-1)?.[1];
    expect(asked).toBeDefined();
    writeFileSync(join(proj, "notes.ts"), "export const notes = 2;\n", "utf-8");
    const refused = guarded(proj, ["gate-start", "code-generation"], chat);
    expect(refused.out).toContain("no longer matches the final reviewed swarm merge (notes.ts)");
    expect(refused.out).toContain(`If their message ${asked} (sent `);
    expect(refused.out).toContain("aidlc-swarm.ts allow-change notes.ts` with --message <id>");
    const allowed = runSwarm(proj, ["allow-change", "notes.ts", "--message", asked as string], chat);
    expect(allowed.rc, allowed.diagnostic).toBe(0);
    // Every Unit has landed: the line promises no landing, only that the change is kept.
    expect((JSON.parse(allowed.out) as { notice: string }).notice)
      .toBe('notes.ts can change during this Code Generation, because you said: "also add the notes file". It is kept.');
    const r = guarded(proj, ["gate-start", "code-generation"], chat);
    expect(r.out).not.toContain("no longer matches the final reviewed swarm merge");
    expect(r.out).not.toContain("Kept them.");
    expect(readAllAuditShards(proj)).toMatch(new RegExp(
      `\\*\\*Event\\*\\*: CHANGE_ACCEPTED\\n(?:\\*\\*[^\\n]*\\n)*?\\*\\*Message Id\\*\\*: ${asked}`));
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy off, files a Unit changed outside its planned files are kept and named once", () => {
    for (const policy of ["strict", "off (set by you)"]) {
      const proj = makeFixture();
      if (policy !== "strict") setPolicy(proj, policy);
      runSwarm(proj, ["prepare", "--batch", "1", "--units", "extra", "--base", "main"]);
      const wt = wtPath(proj, "extra");
      writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
      writeFileSync(join(wt, "extra.ts"), "export const extra = true;\n");
      recordReview(wt, "code-generation", REVIEWER, "extra", "READY", [{ path: "reviewed.ts" }]);
      const finalized = runSwarm(proj, [
        "finalize", "--batch", "1", "--units", "extra", "--claimed", "extra",
        "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
      ]);
      const row = JSON.parse(finalized.out).units.find((unit: { unit: string }) => unit.unit === "extra");
      if (policy === "strict") {
        expect(finalized.rc).toBe(2);
        expect(row?.detail).toContain("outside unit \"extra\"'s source manifest (extra.ts)");
      } else {
        expect(finalized.rc, finalized.diagnostic).toBe(0);
        expect(row?.change_notices).toEqual(["The extra Unit also changed extra.ts outside its planned files. Kept them."]);
        expect(readAllAuditShards(proj)).toMatch(/\*\*Event\*\*: CHANGE_ACCEPTED[\s\S]*?\*\*Changed\*\*: extra\.ts/);
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with Guard Policy off, a Unit whose list of files changed after its review keeps the review", () => {
    for (const policy of ["strict", "off (set by you)"]) {
      const proj = makeFixture();
      if (policy !== "strict") setPolicy(proj, policy);
      runSwarm(proj, ["prepare", "--batch", "1", "--units", "listed", "--base", "main"]);
      const wt = wtPath(proj, "listed");
      writeFileSync(join(wt, "reviewed.ts"), "export const reviewed = true;\n");
      recordReview(wt, "code-generation", REVIEWER, "listed", "READY", [{ path: "reviewed.ts" }]);
      const manifest = join(wt, relative(proj, seededRecordDir(proj)), "construction", "listed", "code-generation", "source-manifest.json");
      writeFileSync(manifest, `${readFileSync(manifest, "utf-8")}\n`);
      const finalized = runSwarm(proj, [
        "finalize", "--batch", "1", "--units", "listed", "--claimed", "listed",
        "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('reviewed.ts')"`,
      ]);
      const row = JSON.parse(finalized.out).units.find((unit: { unit: string }) => unit.unit === "listed");
      if (policy === "strict") {
        expect(finalized.rc).toBe(2);
        expect(row?.detail).toContain("reviewed source manifest binding is missing, corrupt, or no longer matches its review");
      } else {
        expect(finalized.rc, finalized.diagnostic).toBe(0);
        expect(row?.change_notices).toEqual(["The listed Unit's list of files changed after it was reviewed. Kept the review."]);
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

// A repo that joins the work after the stage's baseline was taken (the
// workflow's start here, as a unit-major Code Generation's is) joins that
// baseline as it was at the add, so its existing files are nobody's change;
// what a Unit writes there afterwards still needs a claim.
describe("t314 a repo added during the work joins the stage-entry baseline", () => {
  let proj: string;
  const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");

  function sibling(name: string, files: Record<string, string>): void {
    const dir = join(proj, name);
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(dir, ...path.split("/")), body, "utf-8");
    }
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@test"]);
    git(dir, ["config", "user.name", "t"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "seed"]);
  }

  function intent(...args: string[]): string {
    const r = spawnSync(BUN, [UTILITY, "intent", ...args, "--project-dir", proj], { encoding: "utf-8" });
    if ((r.status ?? -1) !== 0) throw new Error(`intent ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
    return r.stdout;
  }

  function commitIn(repo: string, path: string, body: string): void {
    writeFileSync(join(proj, repo, path), body, "utf-8");
    git(join(proj, repo), ["add", "-A"]);
    git(join(proj, repo), ["commit", "-qm", `edit ${path}`]);
  }

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    sibling("app-a", { "app.ts": "export const a = 1;\n" });
    sibling("payments", { "src/api.ts": "export const api = 1;\n", "README.md": "# payments\n" });
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    seedTwoUnitDag(proj);
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
    restartBaseline(proj);
  });

  afterEach(() => cleanupTestProject(proj));

  function reviewUnitsInAppA(): void {
    commitIn("app-a", "alpha.ts", "export const alpha = 1;\n");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ repo: "app-a", path: "alpha.ts" }]);
    commitIn("app-a", "beta.ts", "export const beta = 2;\n");
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ repo: "app-a", path: "beta.ts" }]);
  }

  test("under strict, a repo's own ignored test output does not refuse a Unit's verdict, and a tracked edit there still does", () => {
    commitIn("app-a", ".gitignore", TEST_OUTPUT_IGNORE);
    restartBaseline(proj);
    commitIn("app-a", "alpha.ts", "export const alpha = 1;\n");
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ repo: "app-a", path: "alpha.ts" }], false, () =>
      testCommandRun(join(proj, "app-a"), 1));
    expect(reviewRows(proj, "REVIEW_COMPLETED")).toHaveLength(1);
    commitIn("app-a", "beta.ts", "export const beta = 2;\n");
    const refusal = verdictRefusal(() =>
      recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ repo: "app-a", path: "beta.ts" }], false, () => {
        testCommandRun(join(proj, "app-a"), 2);
        writeFileSync(join(proj, "app-a", "app.ts"), "export const a = 2;\n", "utf-8");
      }));
    expect(refusal).toStartWith(`${SOURCE_MOVED_REFUSAL} --unit beta --iteration 1 --project-dir `);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("the new repo's existing files are no Unit's change", () => {
    intent("add-repo", "payments");
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/src/api.ts");
    expect(r.out).not.toContain("no Unit's review covers");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a file a Unit writes in the new repo after the add still needs a claim", () => {
    intent("add-repo", "payments");
    commitIn("payments", "src/consent.ts", "export const consent = true;\n");
    reviewUnitsInAppA();
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    const r = gate.rc === 0 ? guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]) : gate;
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("payments/src/consent.ts");
    expect(r.out).not.toContain("payments/src/api.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The clone's install writes repos.json and aidlc.code-workspace at the
  // workspace root (and the managed .gitignore block): AI-DLC's own writes at
  // the add, nobody's change.
  test("a cloned repo's own writes at the workspace root are no Unit's change", () => {
    const bare = join(proj, "..", `${basename(proj)}-payments.git`);
    git(join(proj, "payments"), ["clone", "-q", "--bare", ".", bare]);
    rmSync(join(proj, "payments"), { recursive: true, force: true });
    writeFileSync(join(proj, "repos.json"), '{ "org": "acme", "repos": [{ "name": "app-a" }] }\n', "utf-8");
    intent("add-repo", "payments", "--url", bare);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toContain('"payments"');
    expect(existsSync(join(proj, "aidlc.code-workspace"))).toBe(true);
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("no Unit's review covers");
    expect(r.out).not.toContain("repos.json");
    expect(r.rc, r.out).toBe(0);
    rmSync(bare, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The work's current repos are what the stage walks now, so a repo that left
  // the work leaves the baseline too.
  test("a repo added and removed again leaves nothing to claim", () => {
    intent("add-repo", "payments");
    intent("remove-repo", "payments");
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a repo the stage began with and set-repos left out leaves nothing to claim", () => {
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a", "payments"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    restartBaseline(proj);
    intent("set-repos", "app-a");
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // add-repo --path: the repo the person named beside the workspace; the
  // install writes the repo list in aidlc/ and workspace-sync's two files at
  // the root.
  test("a repo added at the folder the person named: it and the files written at the root are no Unit's change", () => {
    const outside = join(proj, "..", `${basename(proj)}-billing`);
    mkdirSync(join(outside, "lib"), { recursive: true });
    writeFileSync(join(outside, "lib", "bill.ts"), "export const bill = 1;\n", "utf-8");
    git(outside, ["init", "-q"]);
    git(outside, ["config", "user.email", "t@test"]);
    git(outside, ["config", "user.name", "t"]);
    git(outside, ["add", "-A"]);
    git(outside, ["commit", "-qm", "seed"]);
    intent("add-repo", "billing", "--path", `../${basename(proj)}-billing`);
    expect(existsSync(join(proj, "aidlc", "repos.json"))).toBe(true);
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("no Unit's review covers");
    expect(r.out).not.toContain("repos.json");
    expect(r.out).not.toContain("lib/bill.ts");
    expect(r.rc, r.out).toBe(0);
    rmSync(outside, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A take's likely repo the work records but this workspace has no copy of:
  // cloned on the person's yes, after the stage began.
  test("a repo the work records, cloned after the stage began: its files are no Unit's change", () => {
    const bare = join(proj, "..", `${basename(proj)}-payments.git`);
    git(join(proj, "payments"), ["clone", "-q", "--bare", ".", bare]);
    rmSync(join(proj, "payments"), { recursive: true, force: true });
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }, { name: "payments", url: bare }] })}\n`, "utf-8");
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a", "payments"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    restartBaseline(proj);
    expect(intent("add-repo", "payments")).toContain("it was already one of this piece of work's repos.");
    expect(existsSync(join(proj, "payments", "src", "api.ts"))).toBe(true);
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/");
    expect(r.out).not.toContain("aidlc.code-workspace");
    expect(r.rc, r.out).toBe(0);
    rmSync(bare, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The same repo cloned by git itself, inside the stage (a live run's Code
  // Generation plan, step 1: "Clone the reports repo"): nothing records the
  // clone, and its files as its remote holds them are still nobody's change.
  function clonedByGitAfterTheStageBegan(cloneFlags: string[] = []): string {
    // A link and a script, so the repo as its remote holds it lists as the walk lists it on disk.
    mkdirSync(join(proj, "payments", "bin"), { recursive: true });
    writeFileSync(join(proj, "payments", "bin", "run.sh"), "#!/bin/sh\necho run\n", "utf-8");
    chmodSync(join(proj, "payments", "bin", "run.sh"), 0o755);
    symlinkSync("api.ts", join(proj, "payments", "src", "api-link.ts"));
    git(join(proj, "payments"), ["add", "-A"]);
    git(join(proj, "payments"), ["commit", "-qm", "link and script"]);
    const bare = join(proj, "..", `${basename(proj)}-payments.git`);
    git(join(proj, "payments"), ["clone", "-q", "--bare", ".", bare]);
    rmSync(join(proj, "payments"), { recursive: true, force: true });
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a", "payments"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    restartBaseline(proj);
    git(proj, ["clone", "-q", ...cloneFlags, bare, "payments"]);
    git(join(proj, "payments"), ["config", "user.email", "t@test"]);
    git(join(proj, "payments"), ["config", "user.name", "t"]);
    return bare;
  }

  // Git for Windows writes a committed link as a plain file holding its text
  // (core.symlinks false); here the clone is told to do the same.
  test.each([
    ["", [] as string[]],
    [", its links written as plain files", ["-c", "core.symlinks=false"]],
  ])("a repo the work records, cloned by git itself after the stage began%s: its files are no Unit's change", (_how, flags) => {
    const bare = clonedByGitAfterTheStageBegan(flags);
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/");
    expect(r.rc, r.out).toBe(0);
    rmSync(bare, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test.each([
    ["changed", (): void => writeFileSync(join(proj, "payments", "README.md"), "# payments, edited after the clone\n", "utf-8"), "payments/README.md"],
    ["committed", (): void => commitIn("payments", "src/consent.ts", "export const consent = true;\n"), "payments/src/consent.ts"],
  ] as const)("a repo cloned by git itself after the stage began: a file %s there since is still named", (_how, since, named) => {
    const bare = clonedByGitAfterTheStageBegan();
    since();
    reviewUnitsInAppA();
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    const r = gate.rc === 0 ? guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]) : gate;
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(named);
    for (const kept of ["payments/src/api.ts", "payments/src/api-link.ts", "payments/bin/run.sh", "payments/README.md"]) {
      if (kept !== named) expect(r.out).not.toContain(kept);
    }
    rmSync(bare, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // What the repo's remote branch holds, pushed from here or pulled from a
  // teammate, is nobody's change in this work, as everywhere else.
  test.each([
    ["committed and pushed", (): void => {
      commitIn("payments", "src/consent.ts", "export const consent = true;\n");
      git(join(proj, "payments"), ["push", "-q", "origin", "HEAD"]);
    }],
    ["committed by a teammate and pulled", (): void => {
      const bare = join(proj, "..", `${basename(proj)}-payments.git`);
      const mate = `${bare}-mate`;
      git(proj, ["clone", "-q", bare, mate]);
      git(mate, ["config", "user.email", "mate@test"]);
      git(mate, ["config", "user.name", "mate"]);
      mkdirSync(join(mate, "src"), { recursive: true });
      writeFileSync(join(mate, "src", "consent.ts"), "export const consent = true;\n", "utf-8");
      git(mate, ["add", "-A"]);
      git(mate, ["commit", "-qm", "a teammate's change"]);
      git(mate, ["push", "-q", "origin", "HEAD"]);
      rmSync(mate, { recursive: true, force: true });
      git(join(proj, "payments"), ["pull", "-q", "--no-rebase"]);
    }],
  ] as const)("a repo cloned by git itself after the stage began: a file %s there since is the branch's, and nothing is named", (_how, since) => {
    const bare = clonedByGitAfterTheStageBegan();
    since();
    reviewUnitsInAppA();
    const gate = guarded(proj, ["gate-start", "code-generation"], { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" });
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("payments/");
    rmSync(bare, { recursive: true, force: true });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("after a remove and a second add, the latest add's listing is the one that counts", () => {
    intent("add-repo", "payments");
    commitIn("payments", "README.md", "# payments, edited between the adds\n");
    intent("remove-repo", "payments");
    intent("add-repo", "payments");
    reviewUnitsInAppA();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("payments/README.md");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Work with no Units reviews Code Generation once, for the whole stage. A
  // repo that joins after that review joins as it was at the add: nothing in it
  // changed after the review, so the review stands and nothing is named.
  function reviewTheStageThenAddPayments(): void {
    rmSync(join(seededRecordDir(proj), "inception", "units-generation", "unit-of-work-dependency.md"));
    commitIn("app-a", "app.ts", "export const a = 2;\n");
    recordReview(proj);
    intent("add-repo", "payments");
  }

  test("under strict, a repo added after the stage's review does not hold the review stale", () => {
    reviewTheStageThenAddPayments();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.out).not.toContain("project source changed after");
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under off, a repo added after the stage's review is not named as changed after it", () => {
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: off (set by you)"));
    reviewTheStageThenAddPayments();
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("changed after the Code Generation review");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under strict, a file changed in the added repo after the add still holds the review, named alone, until the one recovery review", () => {
    reviewTheStageThenAddPayments();
    commitIn("payments", "README.md", "# payments, edited after the add\n");
    const held = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(held.rc).not.toBe(0);
    expect(held.out).toContain("What changed: payments/README.md;");
    recordReview(proj);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("under off, a repo the review saw and the work no longer has is not named as changed after it", () => {
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a", "payments"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    restartBaseline(proj);
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      /^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: off (set by you)"));
    rmSync(join(seededRecordDir(proj), "inception", "units-generation", "unit-of-work-dependency.md"));
    commitIn("app-a", "app.ts", "export const a = 2;\n");
    recordReview(proj);
    intent("set-repos", "app-a");
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("changed after the Code Generation review");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Without the add's snapshot the repo cannot be read as it joined: the review
  // compares as it did before the repo joined.
  test("under strict, an added repo whose snapshot is not on this machine still holds the review, as before", () => {
    reviewTheStageThenAddPayments();
    expect(dropRepoBaselineAdditions(proj)).toBeGreaterThan(0);
    const held = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(held.rc).not.toBe(0);
    expect(held.out).toContain("What changed: payments/README.md, payments/src/api.ts;");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

// Work an earlier release started records the project's own git submodule as
// its only repo; the person takes it off mid-Code Generation (remove-repo), so
// the project folder is the work's repo again. Its walk reads the submodule's
// files under the project's own paths and the project's folders for the first
// time: the stage-entry baseline compares across that change, so what nobody
// changed is not called changed and each path is named once.
describe("t314 a submodule taken off the work keeps the stage-entry baseline", () => {
  let proj: string;
  let library: string;
  const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");

  function intent(...args: string[]): string {
    const r = spawnSync(BUN, [UTILITY, "intent", ...args, "--project-dir", proj], { encoding: "utf-8" });
    if ((r.status ?? -1) !== 0) throw new Error(`intent ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
    return r.stdout;
  }

  function writeIn(path: string, body: string): void {
    mkdirSync(join(proj, ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(proj, ...path.split("/")), body, "utf-8");
  }

  beforeEach(() => {
    resetAidlcEnv();
    library = mkdtempSync(join(tmpdir(), "t314-submodule-lib-"));
    mkdirSync(join(library, "lib"));
    writeFileSync(join(library, "lib", "strings.ts"), "export const slug = (s: string) => s.toLowerCase();\n", "utf-8");
    seedGitRepo(library);
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    writeIn("package.json", '{ "name": "tally" }\n');
    writeIn("src/tasks.ts", "export const tasks: string[] = [];\n");
    git(proj, ["init", "-q"]);
    git(proj, ["config", "user.email", "t@test"]);
    git(proj, ["config", "user.name", "t"]);
    git(proj, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor"]);
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-qm", "tally with its vendor submodule"]);
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["vendor"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    seedTwoUnitDag(proj);
    guarded(proj, ["checkbox", "code-generation=in-progress"]);
    restartBaseline(proj);
  });

  afterEach(() => {
    cleanupTestProject(proj);
    rmSync(library, { recursive: true, force: true });
  });

  function relaxed(): void {
    const state = seededStateFile(proj);
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: relaxed"));
  }

  // What the review-receipt check said each time it kept a change.
  function keptChanges(): Array<string | null> {
    return readAllAuditShards(proj).split(/\n---\n/)
      .filter((block) => block.includes("**Checkpoint**: review-receipt"))
      .map((block) => auditBlockField(block, "Changed"));
  }

  // The Units wrote their code in the project before the person said yes to
  // taking vendor off (#3712's question at the review request).
  function unitsBuildThenTakeVendorOff(beforeReview?: () => void): void {
    writeIn("src/alpha.ts", "export const alpha = 1;\n");
    writeIn("src/beta.ts", "export const beta = 2;\n");
    intent("remove-repo", "vendor");
    beforeReview?.();
    recordReview(proj, "code-generation", REVIEWER, "alpha", "READY", [{ path: "src/alpha.ts" }]);
    recordReview(proj, "code-generation", REVIEWER, "beta", "READY", [{ path: "src/beta.ts" }], false);
  }

  test("files nobody changed are not called changed after the submodule comes off", () => {
    unitsBuildThenTakeVendorOff();
    const gate = guarded(proj, ["gate-start", "code-generation"]);
    expect(gate.out).not.toContain("vendor");
    expect(gate.out).not.toContain("src/tasks.ts");
    expect(gate.rc, gate.out).toBe(0);
    const r = guarded(proj, ["approve", "code-generation", "--user-input", "ship it"]);
    expect(r.rc, r.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Before the change: an edit and a new file in vendor/, which the walk then
  // read as vendor's own. After it: an edit in the project's own folder.
  test("a change outside the Units on either side of the change is named once", () => {
    relaxed();
    writeIn("vendor/lib/strings.ts", "export const slug = (s: string) => s.trim().toLowerCase();\n");
    writeIn("vendor/lib/extra.ts", "export const extra = true;\n");
    unitsBuildThenTakeVendorOff();
    writeIn("src/tasks.ts", "export const tasks: string[] = [\"first\"];\n");
    const gate = guarded(proj, ["gate-start", "code-generation"]);
    expect(gate.rc, gate.out).toBe(0);
    expect(keptChanges()).toEqual(["src/tasks.ts, vendor/lib/extra.ts, vendor/lib/strings.ts"]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The listing the build-approval line reads the person's files from: a Unit's
  // own file written before the remove is the Unit's, never one they had.
  test("a Unit's own file from before the change is not called one the person had", () => {
    unitsBuildThenTakeVendorOff();
    rmSync(join(proj, "src", "alpha.ts"));
    writeIn("src/alpha-tasks.ts", "export const alpha = 1;\n");
    const changed = broughtFilesChanged(proj, readFileSync(seededStateFile(proj), "utf-8"));
    expect((changed?.files ?? []).map((file) => file.path)).not.toContain("src/alpha.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A remove an earlier release recorded carries no listing of the project
  // folder: vendor's files still compare across the change, each path once.
  test("a remove recorded without its listing still compares vendor's files across the change", () => {
    relaxed();
    unitsBuildThenTakeVendorOff(() => {
      const shard = seededAuditShard(proj);
      const blocks = readFileSync(shard, "utf-8").split(/\n---\n/).map((block) =>
        block.includes("**Removed**: vendor") ? block.replace(/^\*\*Source Baseline Addition\*\*: .*\r?\n/m, "") : block
      );
      writeFileSync(shard, blocks.join("\n---\n"), "utf-8");
      expect(readAllAuditShards(proj)).not.toContain("Source Baseline Addition");
    });
    const gate = guarded(proj, ["gate-start", "code-generation"]);
    expect(gate.rc, gate.out).toBe(0);
    const named = (keptChanges()[0] ?? "").split(", ");
    expect(named).not.toContain("vendor/lib/strings.ts");
    expect(named).not.toContain("vendor/app.ts");
    expect(new Set(named).size).toBe(named.length);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});
