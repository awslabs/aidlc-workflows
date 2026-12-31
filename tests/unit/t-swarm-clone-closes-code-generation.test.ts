// covers: subcommand:aidlc-orchestrate:report, audit:CHANGE_ACCEPTED
//
// A Code Generation built side by side and carried on from a teammate's clone:
// the lead builds batch 1, approves it, lands it and pushes main; the teammate
// clones, approves the check command once (the lead approved it in the lead's
// copy, not this one), builds and approves batch 2. The written reviews of the lead's Units
// are not on the clone (the .gitignore AI-DLC ships keeps them out of Git; the
// audit, which records each review's result, is committed). Once every
// batch is approved, the close keeps each such review's recorded verdict under
// every Guard Policy, says one line per Unit, once, and the stage closes; the
// lead's machine after it pulls the teammate's batch does the same for the
// teammate's Unit. A Unit reviewed in two passes is said once, and its row names
// the last pass; so is a Unit of a batch the lead sent back and built again,
// its row naming the review in force. Batch 1 stays approved on the clone after the teammate's batch
// lands and after the close. A written review that is here but altered, and a
// batch not yet approved, still stop the close; a machine with its records says
// nothing there.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  auditBlockField, authorizedVerificationCommand, readAuditShardEvents, recordDir,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { resolveSwarmCheckpoint } from "../../dist/claude/.claude/tools/aidlc-swarm-checkpoints.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { seedBoltDagBatches, seededStateFile } from "../harness/fixtures.ts";
import {
  approvePlan, CHECK, cleanupCheckpointFixtures, fixtureWithShippedGitignore, git, humanChoice, nextDirective, prepare,
  projects, publish, recordCommand, reviewRevisedSource, runCheckpointTool, STAGE, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import { land, ok, type Run, UNITS } from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const REVIEWER = "aidlc-architecture-reviewer-agent";
const NOT_HERE = "(review text not on this machine)";
const KEPT = (unit: string) =>
  `The written review for Code Generation (unit ${unit}) is not on this machine; using its recorded verdict.`;

function reviewText(verdict: string, iteration: number, prior: string, found: string): string {
  return `## Review\n\n**Verdict:** ${verdict}\n**Reviewer:** ${REVIEWER}\n**Date:** 2026-01-01T00:00:00Z\n` +
    `**Iteration:** ${iteration}\n\n### Findings\n\n**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n` +
    `${prior}\n**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n${found}\n` +
    `### Summary\n\n${verdict === "READY" ? "Ready." : "Not ready."}\n`;
}

// The Unit's review in two passes, in its worktree: NOT-READY with one finding,
// its code summary repaired, then READY.
function reviewInTwoPasses(pd: string, unit: string): void {
  const child = wt(pd, unit);
  const dir = codeGenerationRecordDir(child, unit);
  writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({
    stage: STAGE, unit, version: 1, writes: [{ path: `src/${unit}.ts` }],
  }));
  const plan = join(dir, "code-generation-plan.md");
  writeFileSync(plan, readFileSync(plan, "utf-8").replace("- [ ] Implement", "- [x] Implement"));
  for (const [iteration, verdict] of [[1, "NOT-READY"], [2, "READY"]] as const) {
    const args = ["review", "--stage", STAGE, "--unit", unit, "--reviewer", REVIEWER, "--iteration", String(iteration),
      "--project-dir", child];
    const asked = ok(runCheckpointTool(child, "tools/aidlc-log.ts", args));
    const file = (JSON.parse(asked.out.split("\n").find((line) => line.startsWith("{")) ?? "{}") as { reviewFile: string })
      .reviewFile;
    const at = isAbsolute(file) ? file : join(child, file);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, iteration === 1
      ? reviewText(verdict, iteration, "", `| Medium | src/${unit}.ts | The summary is missing | Add it |\n`)
      : reviewText(verdict, iteration, "| R-01 | Fixed | Medium | Added |\n", ""));
    ok(runCheckpointTool(child, "tools/aidlc-log.ts", [...args, "--verdict", verdict]));
    if (iteration === 1) {
      const summary = join(dir, "code-summary.md");
      writeFileSync(summary, `${existsSync(summary) ? readFileSync(summary, "utf-8") : ""}\n## Summary\n\nOne step.\n`);
    }
  }
}

function batchCommand(pd: string, action: string, batch: number, units: string[], extra: string[] = []): Run {
  return runCheckpointTool(pd, "tools/aidlc-bolt.ts", [
    "swarm-checkpoint", "--action", action, "--batch", String(batch), "--units", units.join(","),
    "--session", "batch", ...extra, "--project-dir", pd,
  ]);
}

// The person approves the batch at its question.
function approveBatch(pd: string, batch: number, units: string[]): void {
  ok(batchCommand(pd, "ask", batch, units));
  humanChoice(pd, "Approve", "batch");
  const approved = ok(batchCommand(pd, "approve", batch, units, ["--user-input", "Approve"]));
  expect(JSON.parse(approved.out.trim().split(/\r?\n/).at(-1)!).approved).toBe(true);
}

// The lead's machine: alpha and beta built side by side, checked, reviewed
// (`twoPasses` in two passes), finalized, landed, and batch 1 approved.
function leadsBatch(policy: string, twoPasses?: string): string {
  const pd = fixtureWithShippedGitignore(UNITS, null, policy);
  ok(prepare(pd, UNITS));
  for (const unit of UNITS) {
    writeUnitSource(pd, unit, 2);
    ok(swarm(pd, ["check", unit]));
    if (unit === twoPasses) reviewInTwoPasses(pd, unit);
    else reviewRevisedSource(pd, unit);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  for (const unit of UNITS) ok(land(pd, unit));
  approveBatch(pd, 1, UNITS);
  return pd;
}

// The same, but the lead sends batch 1 back at its question once it lands,
// and approves it built again.
function leadsBatchSentBack(policy: string): string {
  const pd = fixtureWithShippedGitignore(UNITS, null, policy);
  ok(prepare(pd, UNITS));
  for (const value of [2, 3]) {
    if (value === 3) {
      ok(batchCommand(pd, "ask", 1, UNITS));
      humanChoice(pd, "Request Changes", "batch");
      ok(batchCommand(pd, "reject", 1, UNITS, ["--user-input", "Request Changes", "--reason", "Please revise both"]));
      for (const unit of UNITS) approvePlan(pd, unit, "landed-revision");
      ok(prepare(pd, UNITS, true));
    }
    for (const unit of UNITS) {
      writeUnitSource(pd, unit, value);
      ok(swarm(pd, ["check", unit]));
      reviewRevisedSource(pd, unit);
    }
    ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
    for (const unit of UNITS) ok(land(pd, unit));
  }
  approveBatch(pd, 1, UNITS);
  return pd;
}

// The records committed and main pushed to the team's remote.
function pushed(pd: string): string {
  git(pd, ["add", "-A"]);
  git(pd, [...ID, "commit", "-qm", "the records"]);
  const remote = mkdtempSync(join(tmpdir(), "t-clone-close-remote-"));
  projects.push(remote);
  git(remote, ["init", "-q", "--bare", "-b", "main", "origin.git"]);
  git(pd, ["push", "-q", join(remote, "origin.git"), "main"]);
  return join(remote, "origin.git");
}

// The teammate's own clone, over Git's transport, with their identity; the Unit
// DAG is seeded as on the first machine (AI-DLC rebuilds it from the records).
function cloneOf(pd: string, remote: string): string {
  const clone = mkdtempSync(join(tmpdir(), "t-clone-close-"));
  projects.push(clone);
  git(tmpdir(), ["clone", "-q", pathToFileURL(remote).href, clone]);
  seedBoltDagBatches(clone, [UNITS, ["later"]]);
  git(clone, ["config", "user.name", "A Teammate"]);
  git(clone, ["config", "user.email", "teammate@example.com"]);
  ok(runCheckpointTool(clone, "tools/aidlc.ts", ["engine", "intent", "switch", basename(recordDir(pd)!)]));
  return clone;
}

// Batch 2 (later) planned, built, checked, reviewed, finalized and landed here.
function buildsLater(pd: string, twoPasses = false): void {
  publish(pd, ["later"]);
  approvePlan(pd, "later");
  git(pd, ["add", "-A"]);
  git(pd, [...ID, "commit", "-qm", "plan for later"]);
  ok(swarm(pd, ["prepare", "--batch", "2", "--units", "later", "--base", "main"]));
  writeUnitSource(pd, "later", 2);
  // A copy with no approval of the command is asked once before its first check: the person approves it here.
  if (!authorizedVerificationCommand(pd, readFileSync(seededStateFile(pd), "utf-8"))) recordCommand(pd, CHECK);
  ok(swarm(pd, ["check", "later"]));
  if (twoPasses) reviewInTwoPasses(pd, "later");
  else reviewRevisedSource(pd, "later");
  ok(swarm(pd, ["finalize", "--batch", "2", "--units", "later", "--claimed", "later"]));
  ok(land(pd, "later"));
}

type Reported = Run & { kind?: string; reason_codes?: string[]; lines: string[] };

// The closing step's report: its lines for the person and its answer.
function report(pd: string, result: string): Reported {
  const run = ok(runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", [
    "report", "--stage", STAGE, "--result", result, "--project-dir", pd,
  ]));
  const lines: string[] = [];
  let answer: { kind?: string; reason_codes?: string[] } = {};
  for (const line of run.out.split(/\r?\n/)) {
    try {
      const parsed = JSON.parse(line) as { change_notices?: string[]; kind?: string; reason_codes?: string[] };
      if (Array.isArray(parsed.change_notices)) lines.push(...parsed.change_notices);
      if (parsed.kind) answer = parsed;
    } catch {
      // Not a JSON line.
    }
  }
  return { ...run, kind: answer.kind, reason_codes: answer.reason_codes, lines };
}

// The closing step as the swarm protocol says it: awaiting-approval, then
// approved with no input of the person's; every line the two say.
function closes(pd: string): string[] {
  expect(nextDirective(pd)).toMatchObject({
    kind: "run-stage", stage: STAGE, swarm_settled: true, construction_policy: { completion_only: true },
  });
  const shown = report(pd, "awaiting-approval");
  expect(shown.kind, shown.out).toBe("print");
  const done = report(pd, "approved");
  expect(done.kind, done.out).toBe("done");
  expect(readFileSync(seededStateFile(pd), "utf-8")).toContain("- [x] code-generation");
  expect(nextDirective(pd)).toMatchObject({ kind: "run-stage", stage: "build-and-test" });
  return [...shown.lines, ...done.lines];
}

function keptVerdicts(pd: string, unit: string) {
  return readAuditShardEvents(pd).filter((row) => row.event === "CHANGE_ACCEPTED" &&
    auditBlockField(row.block, "Checkpoint") === "review-receipt" && auditBlockField(row.block, "Unit") === unit &&
    auditBlockField(row.block, "Current") === NOT_HERE);
}

function lastReviewDigest(pd: string, unit: string): string | null {
  const review = readAuditShardEvents(pd).filter((row) => row.event === "REVIEW_COMPLETED" &&
    auditBlockField(row.block, "Stage") === STAGE && auditBlockField(row.block, "Unit") === unit).at(-1);
  return review ? auditBlockField(review.block, "Review Record Digest") : null;
}

const batchOneApproved = (pd: string): boolean => resolveSwarmCheckpoint(pd, 1, UNITS).approved;

describe("a teammate's clone closes Code Generation on the reviews as recorded", () => {
  for (const policy of ["strict", "relaxed", "off"]) {
    test(`${policy}: batch 1 stays approved, the stage closes, each of the lead's Units is said once`, () => {
      const pd = leadsBatch(policy);
      const clone = cloneOf(pd, pushed(pd));
      buildsLater(clone);
      expect(batchOneApproved(clone)).toBe(true);
      approveBatch(clone, 2, ["later"]);
      expect(batchOneApproved(clone)).toBe(true);
      const said = closes(clone);
      // Under strict the close is where the lead's reviews are first read here;
      // relaxed and off said each line at an earlier step already.
      expect(said.filter((line) => line.startsWith("The written review for")))
        .toEqual(policy === "strict" ? UNITS.map(KEPT) : []);
      if (policy === "strict") expect(said).toEqual(UNITS.map(KEPT));
      expect(batchOneApproved(clone)).toBe(true);
      for (const unit of UNITS) expect(keptVerdicts(clone, unit)).toHaveLength(1);
    });
  }

  for (const policy of ["strict", "relaxed"]) {
    test(`${policy}: a Unit of the lead's reviewed in two passes is said once, its row naming the last pass`, () => {
      const pd = leadsBatch(policy, "alpha");
      const clone = cloneOf(pd, pushed(pd));
      buildsLater(clone);
      approveBatch(clone, 2, ["later"]);
      const said = closes(clone);
      if (policy === "strict") expect(said.filter((line) => line === KEPT("alpha"))).toHaveLength(1);
      const rows = keptVerdicts(clone, "alpha");
      expect(rows).toHaveLength(1);
      expect(auditBlockField(rows[0].block, "Recorded")).toBe(lastReviewDigest(clone, "alpha"));
    });
  }

  test("strict: a batch the lead sent back and built again: each of its Units is said once, its row naming the review in force", () => {
    const pd = leadsBatchSentBack("strict");
    const clone = cloneOf(pd, pushed(pd));
    buildsLater(clone);
    approveBatch(clone, 2, ["later"]);
    expect(closes(clone)).toEqual(UNITS.map(KEPT));
    for (const unit of UNITS) {
      const rows = keptVerdicts(clone, unit);
      expect(rows).toHaveLength(1);
      expect(auditBlockField(rows[0].block, "Recorded")).toBe(lastReviewDigest(clone, unit));
    }
  });

  test("strict: the lead's machine after it pulls the teammate's two-pass batch says that Unit once and closes", () => {
    const pd = leadsBatch("strict");
    const remote = pushed(pd);
    const clone = cloneOf(pd, remote);
    buildsLater(clone, true);
    approveBatch(clone, 2, ["later"]);
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-qm", "batch 2"]);
    git(clone, ["push", "-q", remote, "main"]);
    git(pd, [...ID, "pull", "-q", "--no-rebase", remote, "main"]);
    expect(closes(pd)).toEqual([KEPT("later")]);
    const rows = keptVerdicts(pd, "later");
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Recorded")).toBe(lastReviewDigest(pd, "later"));
    expect(batchOneApproved(pd)).toBe(true);
  });
});

describe("what still stops the close, and what says nothing", () => {
  test("strict: a written review that is here but altered still stops it", () => {
    const pd = leadsBatch("strict");
    const clone = cloneOf(pd, pushed(pd));
    buildsLater(clone);
    approveBatch(clone, 2, ["later"]);
    const review = readAuditShardEvents(clone).filter((row) => row.event === "REVIEW_COMPLETED" &&
      auditBlockField(row.block, "Unit") === "alpha").at(-1)!;
    const record = join(recordDir(clone)!, auditBlockField(review.block, "Review Record")!);
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "{\"not\":\"that review\"}\n");
    const shown = report(clone, "awaiting-approval");
    expect(shown.reason_codes, shown.out).toContain("REVIEW_EVIDENCE_MISSING");
    expect(shown.lines).not.toContain(KEPT("alpha"));
    expect(keptVerdicts(clone, "alpha")).toHaveLength(0);
    expect(readFileSync(seededStateFile(clone), "utf-8")).toContain("- [-] code-generation");
  });

  test("strict: a batch not approved yet still stops it", () => {
    const pd = leadsBatch("strict");
    const clone = cloneOf(pd, pushed(pd));
    buildsLater(clone);
    expect(nextDirective(clone)).toMatchObject({ swarm_checkpoint: { batch: 2, units: ["later"], approved: false } });
    const shown = report(clone, "awaiting-approval");
    expect(shown.kind, shown.out).not.toBe("print");
    expect(shown.lines).toEqual([]);
    for (const unit of UNITS) expect(keptVerdicts(clone, unit)).toHaveLength(0);
    expect(readFileSync(seededStateFile(clone), "utf-8")).toContain("- [-] code-generation");
  });

  test("strict: the machine that built every batch, with its records, says nothing at the close", () => {
    const pd = leadsBatch("strict");
    buildsLater(pd);
    approveBatch(pd, 2, ["later"]);
    expect(closes(pd)).toEqual([]);
    expect(readAuditShardEvents(pd).filter((row) => row.event === "CHANGE_ACCEPTED")).toEqual([]);
  });
});
