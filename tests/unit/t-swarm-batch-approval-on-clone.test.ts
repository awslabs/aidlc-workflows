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
// read, and a later batch the same. A landing stands in only where it gives what
// the review recorded. A landing the person's own Git changed, a Unit whose change
// was kept at finalize (nothing recorded says its landing is what was kept), and a
// clone that does not hold the landing either (a shallow clone, a branch rewritten)
// read as they do without the reviewed commit, so nothing is asked there. With the
// reviewed commit here, nothing changes.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField, constructionCheckpointGaps, findStageBySlug, readAuditShardEvents, recordDir,
  workspaceSourceListing, writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { resolveSwarmCheckpoint } from "../../dist/claude/.claude/tools/aidlc-swarm-checkpoints.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  seedAidlcMemory, seedBoltDagBatches, seededStateFile, setupWorktreeFixture,
} from "../harness/fixtures.ts";
import {
  approvePlan, CHECK, cleanupCheckpointFixtures, fixture, fixtureWithShippedGitignore, git, humanChoice,
  ISOLATED_GIT_ENV, nextDirective, plan, prepare, projects, publish, recordCommand, reviewRevisedSource,
  runCheckpointTool, STAGE, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import { land, ok, UNITS } from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const UNAVAILABLE = "immutable reviewed Source Commit is unavailable or has unsafe paths; restore the reviewed commit";
const DRIFT = "alpha: claimed source differs from the verified native Source Commit";

type Shape = {
  policy?: string;
  // The person's own pre-commit hook adds a line to src/alpha.ts as it lands,
  // or, with "revert", writes it back as it was reviewed.
  hook?: boolean | "revert";
  // alpha's code changes after its review, and finalize keeps the change.
  keep?: boolean;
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
    if (made || shape.repo) copyDocuments(pd, unit);
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit);
  }
  if (shape.keep) writeUnitSource(pd, "alpha", 7);
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  if (shape.hook) formatOnCommit(pd, shape.hook === "revert" ? "export const alpha = 2;\\n" : null);
  for (const unit of UNITS) ok(land(pd, unit));
  return pd;
}

// In a workspace the records stay at its root: the worker writes the stage's
// documents in its worktree, as the swarm protocol has it.
function copyDocuments(pd: string, unit: string): void {
  cpSync(codeGenerationRecordDir(pd, unit), codeGenerationRecordDir(wt(pd, unit), unit), { recursive: true, force: false });
}

function formatOnCommit(pd: string, content: string | null): void {
  const hooks = join(pd, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-commit"), [
    "#!/bin/sh",
    "if git diff --cached --name-only | grep -q '^src/alpha.ts$'; then",
    content === null ? "  printf '// formatted\\n' >> src/alpha.ts" : `  printf '${content}' > src/alpha.ts`,
    "  git add src/alpha.ts",
    "fi", "",
  ].join("\n"));
  chmodSync(join(hooks, "pre-commit"), 0o755);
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

describe("where the landing does not stand in, the batch reads as it does without the reviewed commit", () => {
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

  for (const policy of ["strict", "relaxed"]) {
    for (const asked of [true, false]) {
      test(`${policy}: a landing the person's pre-commit hook changed, pruned ${asked ? "after its question" : "before anyone asked"}`, () => {
        const pd = built({ policy, hook: true });
        if (asked && policy === "strict") ok(batchCommand(pd, "ask"));
        if (asked && policy !== "strict") approveBatch(pd);
        prune(pd);
        const read = status(pd);
        expect(read).toMatchObject({ ready: false, approved: false, send_back_only: false });
        expect(read.errors.some((error) => error.startsWith("alpha: ") && error.includes(UNAVAILABLE))).toBe(true);
        const refused = batchCommand(pd, "ask");
        expect(refused.code).not.toBe(0);
        expect(`${refused.out}${refused.err}`).toContain("not ready");
        expect(readAuditShardEvents(pd).filter((row) => row.event === "CHANGE_ACCEPTED" &&
          auditBlockField(row.block, "Checkpoint") === "swarm-batch" &&
          (auditBlockField(row.block, "Details") ?? "").includes("list of files"))).toHaveLength(0);
      });
    }
  }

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

test("with the reviewed commit here, a landing the person's hook changed is read against it, as before", () => {
  const pd = built({ hook: true });
  expect(status(pd)).toMatchObject({ ready: false, approved: false, send_back_only: true, errors: [DRIFT] });
});
