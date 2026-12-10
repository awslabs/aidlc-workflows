// covers: subcommand:aidlc-bolt:swarm-checkpoint, function:readCommittedUnitSourceManifest, audit:SWARM_SOURCE_MERGED
//
// A batch built side by side is checked against the commit each Unit was
// reviewed at. Only the machine that built the batch has those commits, and only
// until Git prunes them: the landing deletes the ref that held each one. A
// teammate's clone made after the batch was approved, landed and pushed, and the
// first machine after `git gc --prune=now`, read each Unit's landing commit
// instead, the one its landing record names, so the approval stands there and
// Code Generation's approval finds no batch left to approve; a batch not yet approved can be asked, approved and sent
// back there; in a workspace of several repositories each Unit's own repository is
// read, and a later batch the same. A landing stands in where it gives what the
// review recorded; where it does not, the listing each Unit's review committed
// beside its manifest stands for the reviewed files, so a landing the person's
// own Git changed, a clash settled by hand, a file Git merged from both sides, a
// batch sent back and built again, and a Unit whose documents finalize kept read
// there as on the machine that built the batch. A Unit whose code finalize kept
// (nothing recorded says its landing is what was kept), a listing that does not
// hash to its review or is not there, one a release from before line endings
// were read as LF wrote over CRLF, and a clone that does not hold the
// landing either (a shallow clone, a branch rewritten) read as they do without
// the reviewed commit, so nothing is asked there. A batch sent back and built
// again leaves no kept change of its sent-back reviews in the record.
//
// Where the review's listing stands in, a file's executable bit is compared as
// git on the clone compares it: on a clone whose git keeps none (core.fileMode
// off, as on Windows) a file's two modes read as one, so a change of the bit
// alone after the landing is not noticed there, as git does not notice it, and
// on one whose git keeps the bit it still sends the batch back; a file the
// review lists as not executable that git holds as executable from its landing
// on, as a review made on Windows lists it, reads as reviewed.
//
// With the reviewed commit here, under strict, a Unit's files as its own landing
// left them count as checked: what the person's own Git did to them as they landed
// (a pre-commit hook that stages its change, or leaves it unstaged), and a fix
// staged after their hook refused the landing (an edit made then and left unstaged
// too), are asked about with Approve and Request Changes, and the approval holds
// when the Guard Policy changes after it (and after Git prunes the reviewed
// commit, where the hook left its change unstaged). The listing the landing kept
// is read, or its commit where that listing is not on the machine. Its entry's
// list of the files the person's git changed is never cut, so a hook that changed
// more than 20 is asked about the same way, while the landing's line still names
// 20 and how many more. A
// change after the landing still sends the batch back, and so does a landing whose
// clash was settled by hand (its entry names those files under Settled by hand),
// against an earlier Unit or a change the person asked for on main, as a squash or
// a merge, in one repository or several, under Continue automatically too; so does
// a file Git merged from both sides, an entry written before Settled by hand was,
// an entry an earlier release wrote that named 20 files and then how many more, and
// a file whose name holds the entry's ", " or, as its last name, ends like its
// " +N more". Relaxed and off keep such a change with its line, as before.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField, boltSlugForUnit, constructionCheckpointGaps, findStageBySlug, readAuditShardEvents, recordDir,
  workspaceSourceListing, writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { resolveSwarmCheckpoint } from "../../dist/claude/.claude/tools/aidlc-swarm-checkpoints.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  seedAidlcMemory, seedBoltDagBatches, seededStateFile, setupWorktreeFixture,
} from "../harness/fixtures.ts";
import {
  approvePlan, CHECK, cleanupCheckpointFixtures, fixture, fixtureWithShippedGitignore, fixtureWithSource, git, humanChoice,
  ISOLATED_GIT_ENV, nextDirective, plan, prepare, projects, publish, recordCommand, reviewRevisedSource,
  runCheckpointTool, STAGE, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import { land, ok, type Run, snapshots, UNITS } from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const UNAVAILABLE = "immutable reviewed Source Commit is unavailable or has unsafe paths; restore the reviewed commit";
const DRIFT = "alpha: claimed source differs from the verified native Source Commit";

type Shape = {
  policy?: string;
  // The person's own pre-commit hook adds a line to src/alpha.ts as it lands,
  // or, with "revert", writes it back as it was reviewed; with "unstaged" it
  // adds the line and stages nothing; with "refuse" it refuses alpha's landing
  // over a console.log, and the fix is staged before the same merge again;
  // with "executable" it makes src/alpha.ts executable and stages it, its bit
  // in git too (where git keeps none on disk); with "bit" it sets the bit in
  // git alone, so the file on disk keeps none, as on Windows.
  hook?: boolean | "revert" | "unstaged" | "refuse" | "executable" | "bit";
  // alpha's code changes after its review, and finalize keeps the change.
  keep?: boolean;
  // alpha's documents change after its review, and finalize keeps the change.
  keepDocuments?: boolean;
  // A file Git ignores is written in alpha's folder after its review.
  ignoredAfterReview?: boolean;
  // alpha's file has CRLF line endings in its worktree, as Git checks text out
  // on Windows, and its review hashed the raw bytes, as a release from before
  // line endings were read as LF did.
  crlfReview?: boolean;
  // A project that commits its records, as AI-DLC's own .gitignore part has it.
  committed?: boolean;
  // The Units' code in this repository of a workspace.
  repo?: string;
  // The Unit DAG's batches, when not the fixture's (alpha and beta, then later).
  dag?: string[][];
};

// alpha and beta built side by side: checked, reviewed, finalized, landed.
function built(shape: Shape = {}, made?: () => string): string {
  const policy = shape.policy ?? "strict";
  const pd = made?.() ?? (shape.committed
    ? fixtureWithShippedGitignore(UNITS, null, policy)
    : fixture(UNITS, CHECK, false, shape.repo ?? null, policy));
  if (shape.dag) seedBoltDagBatches(pd, shape.dag);
  if (!made) ok(prepare(pd, UNITS));
  for (const unit of UNITS) {
    writeUnitSource(pd, unit, 2);
    if (unit === "alpha" && shape.hook === "refuse") writeFileSync(join(wt(pd, unit), "src", "alpha.ts"), LOGGED);
    if (made || shape.repo) copyDocuments(pd, unit);
    ok(swarm(pd, ["check", unit]));
    if (unit === "alpha" && shape.crlfReview) reviewedOverCrlf(pd, unit);
    else reviewRevisedSource(pd, unit);
  }
  if (shape.keep) writeUnitSource(pd, "alpha", 7);
  if (shape.keepDocuments) {
    appendFileSync(join(codeGenerationRecordDir(wt(pd), "alpha"), "code-generation-plan.md"), "\nA note after the review.\n");
  }
  if (shape.ignoredAfterReview) writeFileSync(join(wt(pd), "test-run.log"), "tests passed\n");
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  const code = shape.repo ? join(pd, shape.repo) : pd;
  if (shape.hook) formatOnCommit(code, shape.hook);
  const runs: Run[] = [];
  if (shape.hook === "refuse") {
    const refused = land(pd, "alpha");
    expect(JSON.parse(refused.out)).toMatchObject({ status: "commit-refused", staged: ["src/alpha.ts"] });
    writeFileSync(join(code, "src", "alpha.ts"), "export const alpha = 2;\n");
    git(code, ["add", "src/alpha.ts"]);
  }
  for (const unit of UNITS) runs.push(ok(land(pd, unit)));
  landings.set(pd, runs);
  return pd;
}

// AIDLC_TEST_RAW_LINE_ENDINGS has the engine hash the raw bytes, as a release
// from before line endings were read as LF did.
function reviewedOverCrlf(pd: string, unit: string): void {
  const child = wt(pd, unit);
  git(child, ["config", "core.autocrlf", "true"]);
  const file = join(child, "src", `${unit}.ts`);
  writeFileSync(file, readFileSync(file, "utf-8").replace(/\r?\n/g, "\r\n"));
  process.env.AIDLC_TEST_RAW_LINE_ENDINGS = "1";
  ISOLATED_GIT_ENV.AIDLC_TEST_RAW_LINE_ENDINGS = "1";
  try {
    reviewRevisedSource(pd, unit);
  } finally {
    delete process.env.AIDLC_TEST_RAW_LINE_ENDINGS;
    delete ISOLATED_GIT_ENV.AIDLC_TEST_RAW_LINE_ENDINGS;
  }
}

// The review rows as a release from before line endings were read as LF wrote
// them: with no Source Listing.
function reviewRowsWithoutSourceListing(pd: string): void {
  const audit = join(recordDir(pd)!, "audit");
  for (const name of readdirSync(audit).filter((entry) => entry.endsWith(".md"))) {
    const path = join(audit, name);
    writeFileSync(path, readFileSync(path, "utf-8").split(/(?<=\n---\r?\n)/).map((block) =>
      /^\*\*Event\*\*: REVIEW_COMPLETED\r?$/m.test(block) ? block.replace(/^\*\*Source Listing\*\*: .*\r?\n/gm, "") : block).join(""));
  }
}

// What each Unit's landing printed, by project.
const landings = new Map<string, Run[]>();
const LOGGED = "export const alpha = 2;\nconsole.log('debug');\n";

// In a workspace the records stay at its root: the worker writes the stage's
// documents in its worktree, as the swarm protocol has it.
function copyDocuments(pd: string, unit: string): void {
  cpSync(codeGenerationRecordDir(pd, unit), codeGenerationRecordDir(wt(pd, unit), unit), { recursive: true, force: false });
}

// The person's pre-commit hook in the repository `code`, for `file`.
function formatOnCommit(code: string, hook: NonNullable<Shape["hook"]>, file = "src/alpha.ts"): void {
  const hooks = join(code, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-commit"), ["#!/bin/sh", ...(hook === "refuse" ? [
    `if git diff --cached -- ${file} | grep -q 'console.log'; then`,
    `  echo 'lint: ${file} has a console.log' >&2`,
    "  exit 1",
  ] : [
    `if git diff --cached --name-only | grep -q '^${file}$'; then`,
    hook === "revert" ? `  printf 'export const alpha = 2;\\n' > ${file}`
      : hook === "executable" ? `  chmod +x ${file}`
      : hook === "bit" ? `  git update-index --chmod=+x ${file}` : `  printf '// formatted\\n' >> ${file}`,
    ...(hook === "unstaged" || hook === "bit" ? [] : [`  git add ${file}`]),
    ...(hook === "executable" ? [`  git update-index --chmod=+x ${file}`] : []),
  ]), "fi", ""].join("\n"));
  chmodSync(join(hooks, "pre-commit"), 0o755);
}

// alpha and beta built side by side, alpha's file held as executable from the
// project's first commit, as a repository made where git keeps the bit holds a
// script, and the person's hook changing it as it lands.
function executableAlpha(policy: string): string {
  return built({ policy, hook: true }, () => {
    const made = fixtureWithShippedGitignore(UNITS, (code) => {
      chmodSync(join(code, "src", "alpha.ts"), 0o755);
      git(code, ["add", "src/alpha.ts"]);
      git(code, ["update-index", "--chmod=+x", "src/alpha.ts"]);
    }, policy);
    ok(prepare(made, UNITS));
    return made;
  });
}

function batchCommand(pd: string, action: string, batch = 1, units = UNITS, extra: string[] = []) {
  return runCheckpointTool(pd, "tools/aidlc-bolt.ts", [
    "swarm-checkpoint", "--action", action, "--batch", String(batch), "--units", units.join(","),
    "--session", "batch", ...extra, "--project-dir", pd,
  ]);
}

// The person approves the batch at its question.
function approveBatch(pd: string, batch = 1, units = UNITS): void {
  ok(batchCommand(pd, "ask", batch, units));
  humanChoice(pd, "Approve", "batch");
  const approved = ok(batchCommand(pd, "approve", batch, units, ["--user-input", "Approve"]));
  expect(JSON.parse(approved.out).approved).toBe(true);
}

function status(pd: string, batch = 1, units = UNITS) {
  return resolveSwarmCheckpoint(pd, batch, units);
}

function reviewedCommits(pd: string): string[] {
  return UNITS.map((unit) => auditBlockField(readAuditShardEvents(pd).filter((row) =>
    row.event === "SWARM_UNIT_CONVERGED" && auditBlockField(row.block, "Unit name") === unit).at(-1)!.block, "Source Commit")!);
}

function has(repo: string, commit: string): boolean {
  return spawnSync("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`], { env: ISOLATED_GIT_ENV }).status === 0;
}

// Git's own pruning, as `git gc --prune=now` does it on the person's machine.
function prune(repo: string): void {
  git(repo, ["gc", "--prune=now", "-q"]);
}

// The records committed and main pushed to the team's remote; the teammate's
// own clone of it, over Git's transport, with their identity. The fixture's
// Unit DAG is only in the runtime graph, which AI-DLC builds again on every
// machine from the Units' records; it is seeded here as it was on the first
// machine.
function pushed(pd: string): string {
  git(pd, ["add", "-A"]);
  git(pd, [...ID, "commit", "-qm", "the records"]);
  const remote = mkdtempSync(join(tmpdir(), "t-batch-remote-"));
  projects.push(remote);
  git(remote, ["init", "-q", "--bare", "-b", "main", "origin.git"]);
  git(pd, ["push", "-q", join(remote, "origin.git"), "main"]);
  return join(remote, "origin.git");
}

function cloneOf(pd: string, remote: string, batches: string[][], extra: string[] = []): string {
  const clone = mkdtempSync(join(tmpdir(), "t-batch-clone-"));
  projects.push(clone);
  git(tmpdir(), ["clone", "-q", ...extra, pathToFileURL(remote).href, clone]);
  seedBoltDagBatches(clone, batches);
  git(clone, ["config", "user.name", "A Teammate"]);
  git(clone, ["config", "user.email", "teammate@example.com"]);
  // The teammate picks the work, as /aidlc offers it there.
  ok(runCheckpointTool(clone, "tools/aidlc.ts", ["engine", "intent", "switch", basename(recordDir(pd)!)]));
  return clone;
}

// The state the harness fixture writes, under strict.
const STATE = [
  "# State", "## Project Information", "- **Project**: Swarm resume", "- **Scope**: feature",
  "- **Project Type**: Greenfield", "- **State Version**: 8", "## Runtime State",
  "- **Construction Checkpoints**: enabled", "- **Construction Iteration**: stage-major",
  "- **Construction Execution**: swarm", "- **Construction Autonomy Mode**: gated", "- **Skeleton Stance**: off",
  "- **Unit Ownership**: solo", "- **Review Override**: adversarial", "- **Change Control**: strict",
  "- **Bolt Refs**: [empty list]", "- **Worktree Path**: -", "## Scope Configuration",
  "- **Stages to Execute**: all", "- **Stages to Skip**: none", "- **Test Strategy**: Standard",
  "## Stage Progress", "### CONSTRUCTION PHASE",
  ...["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"].map((stage) => `- [x] ${stage} \u2014 EXECUTE`),
  "- [-] code-generation \u2014 EXECUTE", "- [ ] build-and-test \u2014 EXECUTE",
  "## Current Status", "- **Current Stage**: code-generation", "- **Lifecycle Phase**: CONSTRUCTION", "- **Status**: Running", "",
].join("\n");

// A workspace root holding the records beside two repositories, each Unit's
// code in its own: alpha in repo-a, beta in repo-b.
function splitWorkspace(): string {
  const pd = setupWorktreeFixture();
  projects.push(pd);
  const repoOf: Record<string, string> = { alpha: "repo-a", beta: "repo-b" };
  for (const repo of Object.values(repoOf)) {
    const code = join(pd, repo);
    mkdirSync(join(code, "src"), { recursive: true });
    git(code, ["init", "-q", "-b", "main"]);
    for (const key of ["user.name", "user.email"]) git(code, ["config", key, git(pd, ["config", key])]);
    if (process.platform === "win32") git(code, ["config", "core.longpaths", "true"]);
  }
  rmSync(join(pd, ".git"), { recursive: true, force: true });
  rmSync(join(pd, "README.md"));
  seedAidlcMemory(pd);
  writeFileSync(seededStateFile(pd), STATE);
  writeFileSync(join(pd, ".gitignore"), [
    ".aidlc/", "aidlc/.aidlc-*", "aidlc/active-space", "aidlc/spaces/*/intents/active-intent",
    "aidlc/spaces/*/intents/*/audit/", "aidlc/spaces/*/intents/*/runtime-graph.json", "aidlc/spaces/*/intents/*/.aidlc-*", "",
  ].join("\n"));
  const registry = join(pd, "aidlc", "spaces", "default", "intents", "intents.json");
  const entries = JSON.parse(readFileSync(registry, "utf-8"));
  entries[0].repos = Object.values(repoOf);
  writeFileSync(registry, JSON.stringify(entries));
  seedBoltDagBatches(pd, [UNITS, ["later"]]);
  for (const [unit, repo] of Object.entries(repoOf)) {
    writeFileSync(join(pd, repo, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
  }
  const baseline = writeBaselineSourceSnapshot(pd, STAGE, workspaceSourceListing(pd)!);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, pd);
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, "Source Baseline": baseline }, pd);
  recordCommand(pd, CHECK);
  publish(pd, UNITS);
  for (const unit of UNITS) plan(pd, unit);
  for (const repo of Object.values(repoOf)) {
    git(join(pd, repo), ["add", "-A"]);
    git(join(pd, repo), [...ID, "commit", "-qm", "swarm fixture"]);
  }
  for (const unit of UNITS) approvePlan(pd, unit);
  for (const [unit, repo] of Object.entries(repoOf)) {
    ok(swarm(pd, ["prepare", "--batch", "1", "--units", unit, "--base", "main", "--repo", repo]));
  }
  return pd;
}

describe("a batch approved on the machine that built it", () => {
  for (const policy of ["strict", "relaxed", "off"]) {
    test(`${policy}: a teammate's clone made after it landed and main was pushed carries on with no question about it`, () => {
      const pd = built({ policy, committed: true, dag: [UNITS] });
      approveBatch(pd);
      const approved = status(pd);
      const clone = cloneOf(pd, pushed(pd), [UNITS]);
      for (const commit of reviewedCommits(clone)) expect(has(clone, commit)).toBe(false);
      expect(status(clone)).toMatchObject({ ready: true, approved: true, errors: [], fingerprint: approved.fingerprint });
      expect((nextDirective(clone) as { swarm_checkpoint?: unknown }).swarm_checkpoint).toBeUndefined();
      // Code Generation's approval finds no batch of it left to approve there.
      expect(constructionCheckpointGaps(clone, readFileSync(seededStateFile(clone), "utf-8"), findStageBySlug(STAGE)!)).toEqual([]);
    });
  }

  test("the same machine after Git prunes the reviewed commits reads it approved", () => {
    const pd = built();
    approveBatch(pd);
    const approved = status(pd);
    prune(pd);
    for (const commit of reviewedCommits(pd)) expect(has(pd, commit)).toBe(false);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, errors: [], fingerprint: approved.fingerprint });
  });

  test("a later batch, built and approved after it, reads approved with it", () => {
    const pd = built();
    approveBatch(pd);
    publish(pd, ["later"]);
    approvePlan(pd, "later");
    git(pd, ["add", "-A"]);
    git(pd, [...ID, "commit", "-qm", "plan for later"]);
    ok(swarm(pd, ["prepare", "--batch", "2", "--units", "later", "--base", "main"]));
    writeUnitSource(pd, "later", 2);
    ok(swarm(pd, ["check", "later"]));
    reviewRevisedSource(pd, "later");
    ok(swarm(pd, ["finalize", "--batch", "2", "--units", "later", "--claimed", "later"]));
    ok(land(pd, "later"));
    approveBatch(pd, 2, ["later"]);
    const first = status(pd);
    const later = status(pd, 2, ["later"]);
    prune(pd);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, fingerprint: first.fingerprint });
    expect(status(pd, 2, ["later"])).toMatchObject({ ready: true, approved: true, fingerprint: later.fingerprint });
  });
});

describe("in a workspace of several repositories each Unit's own repository is read", () => {
  test("the Units' code in one repository beside the records", () => {
    const pd = built({ repo: "repo-a" });
    approveBatch(pd);
    const approved = status(pd);
    prune(join(pd, "repo-a"));
    for (const commit of reviewedCommits(pd)) expect(has(join(pd, "repo-a"), commit)).toBe(false);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, errors: [], fingerprint: approved.fingerprint });
  });

  test("each Unit in its own repository", () => {
    const pd = built({}, splitWorkspace);
    approveBatch(pd);
    const approved = status(pd);
    prune(join(pd, "repo-a"));
    prune(join(pd, "repo-b"));
    const [alpha, beta] = reviewedCommits(pd);
    expect([has(join(pd, "repo-a"), alpha), has(join(pd, "repo-b"), beta)]).toEqual([false, false]);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, errors: [], fingerprint: approved.fingerprint });
  });
});

test("a batch that landed and was not approved yet can be asked, approved and sent back on a clone", () => {
  const pd = built({ committed: true });
  const url = pushed(pd);
  const clone = cloneOf(pd, url, [UNITS, ["later"]]);
  expect(status(clone)).toMatchObject({ ready: true, approved: false, errors: [] });
  const asked = JSON.parse(ok(batchCommand(clone, "ask")).out);
  expect(asked).toMatchObject({ ready: true, send_back_only: false });
  humanChoice(clone, "Approve", "batch");
  expect(JSON.parse(ok(batchCommand(clone, "approve", 1, UNITS, ["--user-input", "Approve"])).out).approved).toBe(true);
  const other = cloneOf(pd, url, [UNITS, ["later"]]);
  ok(batchCommand(other, "ask"));
  humanChoice(other, "Request Changes", "batch");
  ok(batchCommand(other, "reject", 1, UNITS, ["--user-input", "Request Changes", "--reason", "Revise alpha"]));
  expect(readAuditShardEvents(other).filter((row) => row.event === "GATE_REJECTED" &&
    auditBlockField(row.block, "Checkpoint") === "swarm-batch")).toHaveLength(UNITS.length);
});

describe("where neither the landing nor the review's listing stands in, the batch reads as it does without the reviewed commit", () => {
  test("a shallow clone, and a clone of a branch rewritten since, do not hold the landing either", () => {
    const pd = built({ committed: true });
    approveBatch(pd);
    const url = pushed(pd);
    const shallow = cloneOf(pd, url, [UNITS, ["later"]], ["--depth", "1"]);
    const read = status(shallow);
    expect(read).toMatchObject({ ready: false, approved: false });
    expect(read.errors.filter((error) => error.includes(UNAVAILABLE)).map((error) => error.split(":")[0])).toEqual(UNITS);
    git(pd, ["reset", "-q", "--soft", git(pd, ["rev-list", "--max-parents=0", "HEAD"])]);
    git(pd, [...ID, "commit", "-qm", "one commit"]);
    git(pd, ["push", "-q", "--force", url, "main"]);
    const rewritten = status(cloneOf(pd, url, [UNITS, ["later"]]));
    expect(rewritten).toMatchObject({ ready: false, approved: false });
    expect(rewritten.errors.filter((error) => error.includes(UNAVAILABLE)).map((error) => error.split(":")[0])).toEqual(UNITS);
  });

  for (const policy of ["relaxed", "off"]) {
    test(`${policy}: a Unit whose change finalize kept, changed again as it landed: a clone and the pruned machine ask nothing`, () => {
      const pd = built({ policy, keep: true, hook: true, committed: true });
      approveBatch(pd);
      const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
      const read = status(clone);
      expect(read).toMatchObject({ ready: false, approved: false, send_back_only: false });
      expect(read.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
      // The teammate cannot approve it there, so no approval of theirs reaches the first machine.
      const refused = batchCommand(clone, "ask");
      expect(refused.code).not.toBe(0);
      expect(`${refused.out}${refused.err}`).toContain("not ready");
      expect(readAuditShardEvents(clone).filter((row) => row.event === "GATE_APPROVED" &&
        auditBlockField(row.block, "Checkpoint") === "swarm-batch")).toHaveLength(1);
      expect(status(pd)).toMatchObject({ ready: true, approved: true });
      prune(pd);
      const pruned = status(pd);
      expect(pruned).toMatchObject({ ready: false, approved: false, send_back_only: false });
      expect(pruned.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
    });
  }

  // The first machine reads the kept change it reviewed against; a landing put
  // back as it was reviewed must not read differently on another machine.
  test("relaxed: a Unit whose change finalize kept, put back as reviewed as it landed: the pruned machine asks nothing", () => {
    const pd = built({ policy: "relaxed", keep: true, hook: "revert" });
    expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 2;\n");
    approveBatch(pd);
    prune(pd);
    const read = status(pd);
    expect(read).toMatchObject({ ready: false, approved: false, send_back_only: false });
    expect(read.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
    expect(batchCommand(pd, "ask").code).not.toBe(0);
  });
});

const KEPT = (unit: string, file: string) => `Files from the ${unit} Unit changed after its batch was checked: ${file}. Kept them.`;

// The question on `machine` offers both choices, and says `lines` first.
function askedWithBoth(machine: string, lines: string[] | undefined): void {
  const question = JSON.parse(ok(batchCommand(machine, "ask")).out);
  expect(question).toMatchObject({ ready: true, send_back_only: false });
  expect(asked(machine)).toBe("Approve,Request Changes");
  expect(question.notices).toEqual(lines);
}

function approvedAs(machine: string, fingerprint: string): void {
  expect(status(machine)).toMatchObject({ ready: true, approved: true, errors: [], fingerprint });
}

// The listing `unit`'s review committed beside its manifest, in `pd`'s record.
function reviewedListingOf(pd: string, unit = "alpha"): string {
  const folder = codeGenerationRecordDir(pd, unit);
  return join(folder, readdirSync(folder).find((name) => name.startsWith("reviewed-source-"))!);
}

// alpha and beta built side by side (or as `pd` already holds them), landed,
// sent back at their question, built again and landed again.
function sentBackAndBuiltAgain(policy: string, landedBatch?: string): string {
  const pd = landedBatch ?? built({ policy, committed: true });
  ok(batchCommand(pd, "ask"));
  humanChoice(pd, "Request Changes", "batch");
  ok(batchCommand(pd, "reject", 1, UNITS, ["--user-input", "Request Changes", "--reason", "Please revise both"]));
  for (const unit of UNITS) approvePlan(pd, unit, "landed-revision");
  ok(prepare(pd, UNITS, true));
  for (const unit of UNITS) {
    writeUnitSource(pd, unit, 3);
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  for (const unit of UNITS) ok(land(pd, unit));
  return pd;
}

// beta changes the last line of docs/notes.md, you change its first on main,
// and git merges the two as beta lands. The records are committed.
function mergedFromBothSides(policy: string): string {
  const lines = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
  const pd = fixtureWithShippedGitignore(UNITS, (code) => {
    mkdirSync(join(code, "docs"), { recursive: true });
    writeFileSync(join(code, "docs", "notes.md"), `${lines.join("\n")}\n`);
  }, policy);
  ok(prepare(pd, UNITS));
  for (const [index, unit] of UNITS.entries()) writeUnitSource(pd, unit, index + 2);
  writeFileSync(join(wt(pd, "beta"), "docs", "notes.md"), `${[...lines.slice(0, 7), "eight, from beta"].join("\n")}\n`);
  for (const unit of UNITS) {
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit, unit === "beta" ? ["src/beta.ts", "docs/notes.md"] : ["src/alpha.ts"]);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  theirChangeOnMain(pd, "docs/notes.md", `${["one, from you", ...lines.slice(1)].join("\n")}\n`);
  for (const unit of UNITS) ok(landAs(pd, unit));
  return pd;
}

describe("where the reviewed commit is gone, the listing its review committed stands for it, or the Unit reads as without it", () => {
  for (const policy of ["strict", "relaxed", "off"]) {
    test(`${policy}: a landing your pre-commit hook changed is asked with both choices on a clone, and once you approve it reads approved on a later clone and on this machine after Git prunes`, () => {
      const pd = built({ policy, hook: true, committed: true });
      const before = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
      for (const commit of reviewedCommits(before)) expect(has(before, commit)).toBe(false);
      askedWithBoth(before, policy === "strict" ? undefined : [KEPT("alpha", "src/alpha.ts")]);
      approveBatch(pd);
      const approval = status(pd).fingerprint;
      approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
      prune(pd);
      for (const commit of reviewedCommits(pd)) expect(has(pd, commit)).toBe(false);
      approvedAs(pd, approval);
    });
  }

  test("strict: a clash you settled by hand is sent back on a clone and on this machine after Git prunes, as where it was built", () => {
    const { pd, code } = sharedBatch({ committed: true });
    ok(landAs(pd, "alpha"));
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n");
    sentBack(cloneOf(pd, pushed(pd), [UNITS, ["later"]]));
    prune(pd);
    sentBack(pd);
  });

  test("strict: a file git merged from both sides is sent back on a clone and on this machine after Git prunes, as where it was built", () => {
    const pd = mergedFromBothSides("strict");
    sentBack(cloneOf(pd, pushed(pd), [UNITS, ["later"]]));
    prune(pd);
    sentBack(pd);
  });

  for (const policy of ["relaxed", "off"]) {
    test(`${policy}: a clash you settled by hand is asked with both choices and its kept lines on a clone, and once you approve it reads approved on a later clone and on this machine after Git prunes`, () => {
      const { pd, code } = sharedBatch({ policy, committed: true });
      ok(landAs(pd, "alpha"));
      settled(pd, code, "src/shared.ts", "export const shared = 2;\nexport const sharedBeta = 3;\n");
      askedWithBoth(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), UNITS.map((unit) => KEPT(unit, "src/shared.ts")));
      approveBatch(pd);
      const approval = status(pd).fingerprint;
      approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
      prune(pd);
      approvedAs(pd, approval);
    });

    test(`${policy}: a batch you sent back, built again and approved reads approved on a clone and on this machine after Git prunes`, () => {
      const pd = sentBackAndBuiltAgain(policy);
      approveBatch(pd);
      const approval = status(pd).fingerprint;
      approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
      prune(pd);
      approvedAs(pd, approval);
    });

    test(`${policy}: a Unit whose documents finalize kept reads approved on a clone and on this machine after Git prunes`, () => {
      const pd = built({ policy, keepDocuments: true, committed: true });
      approveBatch(pd);
      const approval = status(pd).fingerprint;
      approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
      prune(pd);
      approvedAs(pd, approval);
    });
  }

  test("relaxed: a file git merged from both sides is asked with both choices and its kept line on a clone, and once you approve it reads approved on a later clone", () => {
    const pd = mergedFromBothSides("relaxed");
    askedWithBoth(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), [KEPT("beta", "docs/notes.md")]);
    approveBatch(pd);
    const approval = status(pd).fingerprint;
    approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
  });

  test("in a workspace of several repositories, a landing the hook of the Units' repository changed reads approved after Git prunes", () => {
    const pd = built({ repo: "repo-a", hook: true });
    approvedByThem(pd);
    const approval = status(pd).fingerprint;
    prune(join(pd, "repo-a"));
    for (const commit of reviewedCommits(pd)) expect(has(join(pd, "repo-a"), commit)).toBe(false);
    approvedAs(pd, approval);
  });

  test("a file git ignores, written in a Unit's folder after its review, and a landing your hook changed: approved after Git prunes", () => {
    const pd = built({ hook: true, ignoredAfterReview: true }, () => {
      const made = fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "*.log\n"), UNITS, "strict");
      ok(prepare(made, UNITS));
      return made;
    });
    approvedByThem(pd);
    const approval = status(pd).fingerprint;
    prune(pd);
    approvedAs(pd, approval);
  });

  // On Windows the review lists the file as not executable, its file system
  // keeping no such bit, and a clone there keeps none either.
  test("relaxed: a file git holds as executable is asked with both choices on a clone whose git keeps no executable bit, and once you approve it reads approved on a clone and on one whose git keeps none, executable on disk or not", () => {
    const pd = executableAlpha("relaxed");
    const before = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    git(before, ["config", "core.fileMode", "false"]);
    askedWithBoth(before, [KEPT("alpha", "src/alpha.ts")]);
    approveBatch(pd);
    const approval = status(pd).fingerprint;
    const remote = pushed(pd);
    approvedAs(cloneOf(pd, remote, [UNITS, ["later"]]), approval);
    for (const onDisk of [0o755, 0o644]) {
      const noBit = cloneOf(pd, remote, [UNITS, ["later"]]);
      git(noBit, ["config", "core.fileMode", "false"]);
      chmodSync(join(noBit, "src", "alpha.ts"), onDisk);
      approvedAs(noBit, approval);
    }
  });

  // The person's hook makes the file executable as it lands, so the landing
  // holds a bit the review did not list.
  test("relaxed: a file reviewed as not executable that its landing holds as executable reads approved on a clone and after Git prunes", () => {
    const pd = built({ policy: "relaxed", hook: "executable", committed: true });
    approveBatch(pd);
    const approval = status(pd).fingerprint;
    const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    prune(pd);
    for (const machine of [clone, pd]) approvedAs(machine, approval);
  });

  // The landing names no file, as for a review made on Windows of a file git
  // held as executable from the start: the review lists it as not executable.
  test("strict: a file the review lists as not executable that git holds as executable, with nothing at its landing naming it, reads approved on a clone and after Git prunes", () => {
    const pd = built({ hook: "bit", committed: true });
    const audit = join(recordDir(pd)!, "audit");
    for (const name of readdirSync(audit).filter((file) => file.endsWith(".md"))) {
      const path = join(audit, name);
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^\*\*Landed changes\*\*: .*\r?\n/gm, ""));
    }
    approveBatch(pd);
    const approval = status(pd).fingerprint;
    const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    expect(git(clone, ["ls-files", "-s", "src/alpha.ts"])).toStartWith("100755 ");
    prune(pd);
    for (const machine of [clone, pd]) approvedAs(machine, approval);
  });

  // git status on such a clone says nothing of the change either.
  test("strict: a change of only a file's executable bit after it landed is not noticed on a clone whose git keeps no executable bit", () => {
    const pd = executableAlpha("strict");
    approveBatch(pd);
    const approval = status(pd).fingerprint;
    const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    git(clone, ["config", "core.fileMode", "false"]);
    chmodSync(join(clone, "src", "alpha.ts"), 0o644);
    expect(git(clone, ["status", "--porcelain", "--", "src"])).toBe("");
    approvedAs(clone, approval);
  });

  // A Windows file system keeps no executable bit, so nothing there can change it alone.
  test.skipIf(process.platform === "win32")("strict: a change of only a file's executable bit after it landed sends the batch back on a clone whose git keeps the bit", () => {
    const pd = executableAlpha("strict");
    approveBatch(pd);
    const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    chmodSync(join(clone, "src", "alpha.ts"), 0o644);
    expect(git(clone, ["status", "--porcelain", "--", "src"])).toBe("M src/alpha.ts");
    const read = status(clone);
    expect(read).toMatchObject({ ready: false, approved: false, send_back_only: true });
    expect(read.errors).toContain(DRIFT);
  });

  // Its listing names the raw bytes, which a clone with LF files cannot read
  // as it reads files.
  test("relaxed: a Unit a release from before line endings were read as LF reviewed over CRLF reads as without the reviewed commit on a clone", () => {
    const pd = built({ policy: "relaxed", committed: true, crlfReview: true });
    reviewRowsWithoutSourceListing(pd);
    approveBatch(pd);
    const clone = cloneOf(pd, pushed(pd), [UNITS, ["later"]]);
    const read = status(clone);
    expect(read).toMatchObject({ ready: false, approved: false, send_back_only: false });
    expect(read.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
    expect(batchCommand(clone, "ask").code).not.toBe(0);
  });

  test("a listing that is not what the review wrote, or is not there, reads as without the reviewed commit", () => {
    const pd = built({ policy: "relaxed", hook: true, committed: true });
    approveBatch(pd);
    const remote = pushed(pd);
    const cases: Array<(clone: string) => void> = [
      (clone) => appendFileSync(reviewedListingOf(clone), "\tsrc/extra.ts\t100644\t0123456789abcdef0123456789abcdef01234567\n"),
      (clone) => writeFileSync(reviewedListingOf(clone), readFileSync(reviewedListingOf(clone, "beta"))),
      (clone) => rmSync(reviewedListingOf(clone)),
    ];
    for (const change of cases) {
      const clone = cloneOf(pd, remote, [UNITS, ["later"]]);
      change(clone);
      const read = status(clone);
      expect(read).toMatchObject({ ready: false, approved: false, send_back_only: false });
      expect(read.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
      expect(batchCommand(clone, "ask").code).not.toBe(0);
    }
  });
});

// What each Unit's review recorded: its digest and fingerprints.
function reviewValues(pd: string): Set<string> {
  return new Set(readAuditShardEvents(pd).filter((row) => row.event === "REVIEW_COMPLETED").flatMap((row) =>
    ["Review Record Digest", "Artifact Fingerprint", "Source Fingerprint", "Unit Source Fingerprint"]
      .map((field) => auditBlockField(row.block, field)).filter((value): value is string => value !== null)));
}

// Each such row is the one line a rebuilt Unit's review request said about its
// sibling's sent-back review.
describe("a batch sent back and built again keeps nothing of its sent-back reviews", () => {
  for (const policy of ["strict", "relaxed", "off"]) {
    test(`${policy}: no kept change names a review you sent back, and the batch reads approved on a clone`, () => {
      const pd = built({ policy, committed: true });
      const sentBack = reviewValues(pd);
      sentBackAndBuiltAgain(policy, pd);
      expect(readAuditShardEvents(pd).filter((row) => row.event === "CHANGE_ACCEPTED" &&
        sentBack.has(auditBlockField(row.block, "Recorded") ?? "")).map((row) => auditBlockField(row.block, "Details"))).toEqual([]);
      approveBatch(pd);
      const approval = status(pd).fingerprint;
      approvedAs(cloneOf(pd, pushed(pd), [UNITS, ["later"]]), approval);
    });
  }
});

// The batch question's choices, as the last ask recorded them.
function asked(pd: string): string | null {
  const row = readAuditShardEvents(pd).filter((event) => event.event === "DECISION_RECORDED" &&
    auditBlockField(event.block, "Checkpoint") === "Swarm Batch Approval").at(-1);
  return row ? auditBlockField(row.block, "Options") : null;
}

function batchRows(pd: string, event: string) {
  return readAuditShardEvents(pd).filter((row) => row.event === event && auditBlockField(row.block, "Checkpoint") === "swarm-batch");
}

// The person approves at the question, which offers both choices, and only
// their Approve is recorded.
function approvedByThem(pd: string, batch = 1, units = UNITS): void {
  const question = JSON.parse(ok(batchCommand(pd, "ask", batch, units)).out);
  expect(question).toMatchObject({ ready: true, send_back_only: false });
  expect(question.notices).toBeUndefined();
  expect(asked(pd)).toBe("Approve,Request Changes");
  humanChoice(pd, "Approve", "batch");
  expect(JSON.parse(ok(batchCommand(pd, "approve", batch, units, ["--user-input", "Approve"])).out).approved).toBe(true);
  expect(auditBlockField(batchRows(pd, "GATE_APPROVED").at(-1)!.block, "User Input")).toBe("Approve");
}

function setPolicy(pd: string, value: string): void {
  const path = seededStateFile(pd);
  writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*(Change Control|Guard Policy)\*\*: .*$/m, `- **Guard Policy**: ${value}`));
}

// AI-DLC's own copy of what alpha's landing left (its row's Source Listing),
// removed from the record as on a machine that lost it, or written over.
function ownListing(pd: string): string {
  const row = readAuditShardEvents(pd).filter((event) => event.event === "SWARM_SOURCE_MERGED" &&
    auditBlockField(event.block, "Unit name") === "alpha").at(-1)!;
  const listing = auditBlockField(row.block, "Source Listing")!.replace(/^sha256:/, "");
  return join(snapshots(pd), `baseline-${listing.slice(0, 12)}.tsv`);
}


describe("under strict, a Unit's files as its own landing left them were checked", () => {
  test("a file your pre-commit hook changed as the Unit landed: the hook's line once, then Approve and Request Changes, and your Approve approves the batch", () => {
    const pd = built({ hook: true });
    expect(landings.get(pd)![0].out).toContain("Your pre-commit hook changed 1 file while landing Unit alpha: src/alpha.ts.");
    expect(status(pd)).toMatchObject({ ready: true, approved: false, send_back_only: false, changed_after_check: false, errors: [] });
    approvedByThem(pd);
    expect(status(pd)).toMatchObject({ ready: true, approved: true });
    expect(batchRows(pd, "CHANGE_ACCEPTED")).toHaveLength(0);
  });

  test("a file changed by hand after the landing still sends the batch back, before its question and after its approval", () => {
    const pd = built({ hook: true });
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    expect(status(pd)).toMatchObject({ ready: false, send_back_only: true, errors: [DRIFT] });
    ok(batchCommand(pd, "ask"));
    expect(asked(pd)).toBe("Request Changes");
    const approved = built({ hook: true });
    approvedByThem(approved);
    writeFileSync(join(approved, "src", "alpha.ts"), "export const alpha = 9;\n");
    expect(status(approved)).toMatchObject({ ready: false, approved: false, send_back_only: true, errors: [DRIFT] });
  });

  test("a fix staged after your hook refused the landing rides along with it: the batch is asked with both choices", () => {
    const pd = built({ hook: "refuse" });
    expect(landings.get(pd)![0].out).toContain("Landed Unit alpha with 1 file changed since your hook refused it: src/alpha.ts.");
    expect(status(pd)).toMatchObject({ ready: true, send_back_only: false, errors: [] });
    approvedByThem(pd);
  });

  test("a file your hook changed and left unstaged counts as checked too: the landing named it once", () => {
    const pd = built({ hook: "unstaged" });
    expect(landings.get(pd)![0].out).toContain("Your git hooks or filters changed 1 file while landing Unit alpha: src/alpha.ts.");
    expect(git(pd, ["status", "--porcelain", "--", "src"])).toBe("M src/alpha.ts");
    expect(status(pd)).toMatchObject({ ready: true, send_back_only: false, errors: [] });
    approvedByThem(pd);
  });

  test("where the landing's own listing is not on this machine, or was written over, its commit answers", () => {
    const lost = built({ hook: true });
    rmSync(ownListing(lost));
    expect(status(lost)).toMatchObject({ ready: true, errors: [] });
    approvedByThem(lost);
    const damaged = built({ hook: true });
    writeFileSync(ownListing(damaged), "damaged\n");
    expect(status(damaged)).toMatchObject({ ready: true, errors: [] });
    approvedByThem(damaged);
  });

  test("in a workspace of several repositories, the hook of the Units' repository: asked with both choices, with the listing here and without it", () => {
    const pd = built({ repo: "repo-a", hook: true });
    expect(landings.get(pd)![0].out).toContain("Your pre-commit hook changed 1 file while landing Unit alpha: repo-a/src/alpha.ts.");
    approvedByThem(pd);
    const lost = built({ repo: "repo-a", hook: true });
    rmSync(ownListing(lost));
    expect(status(lost)).toMatchObject({ ready: true, errors: [] });
    approvedByThem(lost);
  });

  test("a later batch your hook changes is asked with both choices, and the first stays approved", () => {
    const pd = built({ hook: true });
    approvedByThem(pd);
    const first = status(pd);
    publish(pd, ["later"]);
    approvePlan(pd, "later");
    git(pd, ["add", "-A"]);
    git(pd, [...ID, "commit", "-qm", "plan for later"]);
    ok(swarm(pd, ["prepare", "--batch", "2", "--units", "later", "--base", "main"]));
    writeUnitSource(pd, "later", 2);
    ok(swarm(pd, ["check", "later"]));
    reviewRevisedSource(pd, "later");
    ok(swarm(pd, ["finalize", "--batch", "2", "--units", "later", "--claimed", "later"]));
    formatOnCommit(pd, true, "src/later.ts");
    expect(ok(land(pd, "later")).out).toContain("Your pre-commit hook changed 1 file while landing Unit later: src/later.ts.");
    expect(status(pd, 2, ["later"])).toMatchObject({ ready: true, errors: [] });
    approvedByThem(pd, 2, ["later"]);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, fingerprint: first.fingerprint });
  });

  test("a landing your hook changed more than 20 files in names each of them: its line names 20, then Approve and Request Changes, and your Approve approves the batch", () => {
    const files = parts(21);
    const { pd, notices } = hookedFiles(files);
    expect(notices).toEqual([`Your pre-commit hook changed 21 files while landing Unit alpha: ${files.slice(0, 20).join(", ")} +1 more.`]);
    expect(auditBlockField(landingRow(pd).block, "Landed changes")).toBe(files.join(", "));
    expect(status(pd)).toMatchObject({ ready: true, approved: false, send_back_only: false, changed_after_check: false, errors: [] });
    approvedByThem(pd);
  });

  test("a Guard Policy changed after the approval keeps it, either way", () => {
    const strict = built({ hook: true });
    approvedByThem(strict);
    const strictApproval = status(strict);
    setPolicy(strict, "relaxed (set by you)");
    expect(status(strict)).toMatchObject({ ready: true, approved: true, fingerprint: strictApproval.fingerprint });
    const relaxed = built({ policy: "relaxed", hook: true });
    approveBatch(relaxed);
    const relaxedApproval = status(relaxed);
    setPolicy(relaxed, "strict (set by you)");
    expect(status(relaxed)).toMatchObject({ ready: true, approved: true, fingerprint: relaxedApproval.fingerprint });
  });

  test("a clash you combined by hand sends the batch back, for the earlier Unit whose file it changed and for the Unit that clashed", () => {
    const pd = fixture(UNITS, CHECK, false, null, "strict");
    ok(prepare(pd, UNITS));
    UNITS.forEach((unit, index) => {
      writeUnitSource(pd, unit, index + 2);
      writeFileSync(join(wt(pd, unit), "src", "shared.ts"), `export const shared = ${index + 2};\n`);
      ok(swarm(pd, ["check", unit]));
      reviewRevisedSource(pd, unit, [`src/${unit}.ts`, "src/shared.ts"]);
    });
    ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
    ok(land(pd, "alpha"));
    expect(JSON.parse(land(pd, "beta").out)).toMatchObject({ status: "conflict", conflict_files: ["src/shared.ts"] });
    writeFileSync(join(pd, "src", "shared.ts"), "export const shared = 2;\nexport const sharedBeta = 3;\n");
    git(pd, ["add", "src/shared.ts"]);
    ok(land(pd, "beta"));
    const row = readAuditShardEvents(pd).filter((event) => event.event === "SWARM_SOURCE_MERGED" &&
      auditBlockField(event.block, "Unit name") === "beta").at(-1)!;
    expect(auditBlockField(row.block, "Settled by hand")).toBe("src/shared.ts");
    const read = status(pd);
    expect(read).toMatchObject({ ready: false, approved: false, send_back_only: true, errors: [DRIFT, BETA_DRIFT] });
  });
});

const BETA_DRIFT = "beta: claimed source differs from the verified native Source Commit";
const SETTLED = "settled by hand against what was already on main.";
// The chat the person types in, as the host names it to a hook and to the commands the agent runs.
const CHAT = { ...ISOLATED_GIT_ENV, AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: "batch", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };

function landAs(pd: string, unit: string, strategy = "squash"): Run {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", strategy, "--project-dir", pd,
  ], undefined, CHAT);
}

// The person types `prompt` in this chat; the id of the message the hook kept.
function says(pd: string, prompt: string): string {
  ok(runCheckpointTool(pd, "tools/aidlc.ts", ["engine", "hook", "record-human-turn"], {
    hook_event_name: "UserPromptSubmit", session_id: "batch", prompt,
  }, CHAT));
  return auditBlockField(readAuditShardEvents(pd).filter((row) => row.event === "HUMAN_TURN").at(-1)!.block, "Message Id")!;
}

// The person asks for a change to `file` on main while the Units are built,
// makes it and commits it.
function theirChangeOnMain(pd: string, file: string, content: string): void {
  const asked = says(pd, `also change ${file}`);
  ok(runCheckpointTool(pd, "tools/aidlc-swarm.ts", ["allow-change", file, "--message", asked, "--project-dir", pd], undefined, CHAT));
  writeFileSync(join(pd, file), content);
  git(pd, ["add", file]);
  git(pd, [...ID, "commit", "-qm", `change ${file}`]);
}

// The person chose Continue automatically: the state says so and their grant is the latest on record.
function continueAutomatically(pd: string): void {
  const path = seededStateFile(pd);
  writeFileSync(path, readFileSync(path, "utf-8").replace(
    "- **Construction Autonomy Mode**: gated", "- **Construction Autonomy Mode**: autonomous",
  ));
  appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
}

// alpha and beta built side by side, under strict unless `policy` says
// otherwise, both writing src/shared.ts, and alpha its own file too unless
// `onlyShared`.
function sharedBatch(opts: { repo?: string; onlyShared?: boolean; policy?: string; committed?: boolean } = {}): { pd: string; code: string } {
  const pd = opts.committed
    ? fixtureWithShippedGitignore(UNITS, null, opts.policy ?? "strict")
    : fixture(UNITS, CHECK, false, opts.repo ?? null, opts.policy ?? "strict");
  const code = opts.repo ? join(pd, opts.repo) : pd;
  ok(prepare(pd, UNITS));
  UNITS.forEach((unit, index) => {
    if (!opts.onlyShared) writeUnitSource(pd, unit, index + 2);
    writeFileSync(join(wt(pd, unit), "src", "shared.ts"), `export const shared = ${index + 2};\n`);
    if (opts.repo) copyDocuments(pd, unit);
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit, opts.onlyShared ? ["src/shared.ts"] : [`src/${unit}.ts`, "src/shared.ts"]);
  });
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  return { pd, code };
}

// beta's landing clashes on `file`; it is settled by hand to `content` and the
// same merge finishes it, saying the settled line (under Continue automatically
// the line waits for the person's next reply instead).
function settled(pd: string, code: string, file: string, content: string, strategy = "squash", said = true): Run {
  expect(JSON.parse(landAs(pd, "beta", strategy).out)).toMatchObject({ status: "conflict", conflict_files: [file] });
  writeFileSync(join(code, file), content);
  git(code, ["add", file]);
  const landed = ok(landAs(pd, "beta", strategy));
  if (said) expect(landed.out).toContain(SETTLED);
  return landed;
}

// The batch goes back: not ready, the named error, and the question offers Request Changes alone.
function sentBack(pd: string, error = BETA_DRIFT): void {
  const read = status(pd);
  expect(read).toMatchObject({ ready: false, approved: false, send_back_only: true });
  expect(read.errors).toContain(error);
  ok(batchCommand(pd, "ask"));
  expect(asked(pd)).toBe("Request Changes");
}

describe("under strict, a landing whose clash was settled by hand reads as before: the batch goes back", () => {
  test("a clash with a change you asked for on main, settled by hand, sends the batch back", () => {
    const pd = fixture(UNITS, CHECK, false, null, "strict");
    ok(prepare(pd, UNITS));
    writeUnitSource(pd, "alpha", 2);
    writeUnitSource(pd, "beta", 3);
    writeFileSync(join(wt(pd, "beta"), "README.md"), "seed, from beta\n");
    for (const unit of UNITS) {
      ok(swarm(pd, ["check", unit]));
      reviewRevisedSource(pd, unit, unit === "beta" ? ["src/beta.ts", "README.md"] : ["src/alpha.ts"]);
    }
    ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
    theirChangeOnMain(pd, "README.md", "seed, typo fixed\n");
    ok(landAs(pd, "alpha"));
    settled(pd, pd, "README.md", "seed, typo fixed, from beta\n");
    sentBack(pd);
  });

  test("a clash with an earlier Unit, settled to its side as it stood, sends the batch back", () => {
    const { pd, code } = sharedBatch();
    ok(landAs(pd, "alpha"));
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n");
    sentBack(pd);
  });

  test("under Continue automatically, a clash settled by hand is not approved by the agent", () => {
    const { pd, code } = sharedBatch();
    continueAutomatically(pd);
    ok(landAs(pd, "alpha"));
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n", "squash", false);
    expect(status(pd)).toMatchObject({ ready: false, human_required: false, send_back_only: true });
    const refused = batchCommand(pd, "approve");
    expect(refused.code).not.toBe(0);
    expect(`${refused.out}${refused.err}`).toContain("Swarm checkpoint is not ready");
  });

  test("a clash settled away so the landing made no commit, where the commit under it changed only that file, sends the batch back", () => {
    const { pd, code } = sharedBatch({ onlyShared: true });
    ok(landAs(pd, "alpha"));
    const before = git(code, ["rev-parse", "HEAD"]);
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n");
    expect(git(code, ["rev-parse", "HEAD"])).toBe(before);
    sentBack(pd);
  });

  test("a clash settled by hand, then refused by your hook and a fix staged, still sends the batch back", () => {
    const { pd, code } = sharedBatch();
    ok(landAs(pd, "alpha"));
    formatOnCommit(code, "refuse", "src/shared.ts");
    expect(JSON.parse(landAs(pd, "beta").out)).toMatchObject({ status: "conflict" });
    writeFileSync(join(code, "src", "shared.ts"), "export const shared = 2;\nconsole.log('debug');\n");
    git(code, ["add", "src/shared.ts"]);
    expect(JSON.parse(landAs(pd, "beta").out)).toMatchObject({ status: "commit-refused" });
    writeFileSync(join(code, "src", "shared.ts"), "export const shared = 2;\n");
    git(code, ["add", "src/shared.ts"]);
    ok(landAs(pd, "beta"));
    sentBack(pd);
  });

  test("a clash settled by hand that your hook also changes still sends the batch back", () => {
    const { pd, code } = sharedBatch();
    ok(landAs(pd, "alpha"));
    formatOnCommit(code, true, "src/shared.ts");
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n");
    sentBack(pd);
  });

  test("a clash settled by hand in a merge landing sends the batch back", () => {
    const { pd, code } = sharedBatch();
    ok(landAs(pd, "alpha", "merge"));
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n", "merge");
    sentBack(pd);
  });

  test("a clash settled by hand in a workspace of several repositories sends the batch back", () => {
    const { pd, code } = sharedBatch({ repo: "repo-a" });
    ok(landAs(pd, "alpha"));
    settled(pd, code, "src/shared.ts", "export const shared = 2;\n");
    sentBack(pd);
  });

  test("a file git merged by itself from both sides sends the batch back", () => {
    const lines = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
    const pd = fixtureWithSource((code) => {
      mkdirSync(join(code, "docs"), { recursive: true });
      writeFileSync(join(code, "docs", "notes.md"), `${lines.join("\n")}\n`);
    }, UNITS, "strict");
    ok(prepare(pd, UNITS));
    for (const [index, unit] of UNITS.entries()) writeUnitSource(pd, unit, index + 2);
    writeFileSync(join(wt(pd, "beta"), "docs", "notes.md"), `${[...lines.slice(0, 7), "eight, from beta"].join("\n")}\n`);
    for (const unit of UNITS) {
      ok(swarm(pd, ["check", unit]));
      reviewRevisedSource(pd, unit, unit === "beta" ? ["src/beta.ts", "docs/notes.md"] : ["src/alpha.ts"]);
    }
    ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
    theirChangeOnMain(pd, "docs/notes.md", `${["one, from you", ...lines.slice(1)].join("\n")}\n`);
    for (const unit of UNITS) ok(landAs(pd, unit));
    expect(readFileSync(join(pd, "docs", "notes.md"), "utf-8")).toBe(`${["one, from you", ...lines.slice(1, 7), "eight, from beta"].join("\n")}\n`);
    sentBack(pd);
  });

  test("an entry written before Settled by hand was reads as before: the batch goes back", () => {
    const pd = built({ hook: true });
    const audit = join(recordDir(pd)!, "audit");
    for (const name of readdirSync(audit).filter((file) => file.endsWith(".md"))) {
      const path = join(audit, name);
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^\*\*Settled by hand\*\*: .*\r?\n/gm, ""));
    }
    sentBack(pd, DRIFT);
  });

  test("an entry an earlier release wrote, naming 20 of the files and then how many more, reads as before: the batch goes back", () => {
    const files = parts(21);
    const { pd } = hookedFiles(files);
    const cut = `${files.slice(0, 20).join(", ")} +1 more`;
    const audit = join(recordDir(pd)!, "audit");
    for (const name of readdirSync(audit).filter((file) => file.endsWith(".md"))) {
      const path = join(audit, name);
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^\*\*Landed changes\*\*: .*$/m, `**Landed changes**: ${cut}`));
    }
    expect(auditBlockField(landingRow(pd).block, "Landed changes")).toBe(cut);
    sentBack(pd, DRIFT);
  });

  test("a file whose name holds a comma and a space, or ends like +3 more as the entry's last name, that your hook changed sends the batch back", () => {
    for (const file of ["src/a, b.ts", "src/notes +3 more"]) {
      const files = ["src/c.ts", file];
      const { pd } = hookedFiles(files);
      expect(auditBlockField(landingRow(pd).block, "Landed changes")).toBe([...files].sort().join(", "));
      sentBack(pd, DRIFT);
    }
  });
});

// src/part01.ts and on, for a landing of `count` files.
function parts(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `src/part${String(index + 1).padStart(2, "0")}.ts`);
}

// alpha writes `files` and beta its own file, checked, reviewed and finalized;
// the person's pre-commit hook adds a line to each of alpha's files as it lands
// and stages it. What alpha's landing said.
function hookedFiles(files: string[], policy = "strict"): { pd: string; notices: string[] } {
  const pd = fixture(UNITS, CHECK, false, null, policy);
  ok(prepare(pd, UNITS));
  for (const file of files) writeFileSync(join(wt(pd, "alpha"), file), "export const part = 1;\n");
  writeUnitSource(pd, "beta", 3);
  for (const unit of UNITS) {
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit, unit === "alpha" ? files : ["src/beta.ts"]);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  const hooks = join(pd, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "hooked-files"), `${files.join("\n")}\n`);
  writeFileSync(join(hooks, "pre-commit"), [
    "#!/bin/sh",
    "git diff --cached --name-only | grep -Fx -f .git/hooks/hooked-files | while IFS= read -r f; do",
    "  printf '// formatted\\n' >> \"$f\"",
    "  git add -- \"$f\"",
    "done", "",
  ].join("\n"));
  chmodSync(join(hooks, "pre-commit"), 0o755);
  const landed = ok(landAs(pd, "alpha"));
  ok(landAs(pd, "beta"));
  return { pd, notices: JSON.parse(landed.out).notices };
}

function landingRow(pd: string, unit = "alpha") {
  return readAuditShardEvents(pd).filter((event) => event.event === "SWARM_SOURCE_MERGED" &&
    auditBlockField(event.block, "Unit name") === unit).at(-1)!;
}

describe("under strict, as a landing the person's own git changed", () => {
  test("an approved batch whose hook left its change unstaged stays approved after Git prunes the reviewed commit", () => {
    const pd = built({ hook: "unstaged" });
    approvedByThem(pd);
    const approval = status(pd);
    prune(pd);
    expect(status(pd)).toMatchObject({ ready: true, approved: true, fingerprint: approval.fingerprint });
  });

  test("an edit made after your hook refused the landing, and not staged, counts as checked as the landing left it", () => {
    const pd = fixture(UNITS, CHECK, false, null, "strict");
    ok(prepare(pd, UNITS));
    writeFileSync(join(wt(pd, "alpha"), "src", "alpha.ts"), LOGGED);
    writeUnitSource(pd, "beta", 3);
    for (const unit of UNITS) {
      ok(swarm(pd, ["check", unit]));
      reviewRevisedSource(pd, unit);
    }
    ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
    formatOnCommit(pd, "refuse");
    expect(JSON.parse(land(pd, "alpha").out)).toMatchObject({ status: "commit-refused" });
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
    git(pd, ["add", "src/alpha.ts"]);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\nexport const edited = true;\n");
    expect(ok(land(pd, "alpha")).out).toContain("Landed Unit alpha with 1 file changed since your hook refused it: src/alpha.ts.");
    ok(land(pd, "beta"));
    expect(git(pd, ["status", "--porcelain", "--", "src"])).toBe("M src/alpha.ts");
    expect(status(pd)).toMatchObject({ ready: true, send_back_only: false, errors: [] });
    approvedByThem(pd);
  });
});

for (const policy of ["relaxed", "off"]) {
  test(`${policy}: a file your hook changed as the Unit landed is kept with its one line, as before`, () => {
    const pd = built({ policy, hook: true });
    const question = JSON.parse(ok(batchCommand(pd, "ask")).out);
    expect(question.notices).toEqual(["Files from the alpha Unit changed after its batch was checked: src/alpha.ts. Kept them."]);
    expect(batchRows(pd, "CHANGE_ACCEPTED")).toHaveLength(1);
    humanChoice(pd, "Approve", "batch");
    expect(JSON.parse(ok(batchCommand(pd, "approve", 1, UNITS, ["--user-input", "Approve"])).out).approved).toBe(true);
  });

  test(`${policy}: a landing your hook changed more than 20 files in is kept with its one line, as before`, () => {
    const files = parts(21);
    const { pd } = hookedFiles(files, policy);
    const question = JSON.parse(ok(batchCommand(pd, "ask")).out);
    expect(question.notices).toEqual([
      `Files from the alpha Unit changed after its batch was checked: ${files.slice(0, 10).join(", ")} (and 11 more). Kept them.`,
    ]);
    expect(batchRows(pd, "CHANGE_ACCEPTED")).toHaveLength(1);
  });
}
