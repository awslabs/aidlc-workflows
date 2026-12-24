// Helpers for the files that check what a teammate meets on their own machine
// when AI-DLC's own copy of the last landing's list of files is not there:
// t-swarm-landing-list-missing (a Unit's landing), t-swarm-approval-list-missing
// (Code Generation's approval, and a list that is here and does not read back),
// and t-swarm-prepare-list-missing with its -clone and -repos files (the next
// batch's prepare, which checks the plan's approval).

import { expect } from "bun:test";
import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AuditShardEvent, auditBlockField, boltSlugForUnit, intentRepos, readAuditShardEvents, recordDir,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { seedBoltDagBatches, seededStateFile } from "./fixtures.ts";
import {
  approvePlan, fixtureWithSource, git, humanChoice, ISOLATED_GIT_ENV, prepare, publish, reviewRevisedSource,
  runCheckpointTool, STAGE, swarm, writeUnitSource, wt,
} from "./swarm-checkpoint.ts";

export type Run = { code: number | null; out: string; err: string };
export const LINE = "I couldn't check whether anything else in your project changed during Code Generation, so I carried on without that check.";
export const UNITS = ["alpha", "beta"];

export function ok<T extends Run>(run: T): T {
  expect(run.code, `${run.out}\n${run.err}`).toBe(0);
  return run;
}

// Both Units built, checked, reviewed and finalized side by side, as one batch,
// in a project whose .gitignore lists .env from the start.
export function converged(policy: string): string {
  const pd = fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "\n.env\n"), UNITS, policy);
  seedBoltDagBatches(pd, [UNITS]);
  ok(prepare(pd, UNITS));
  for (const unit of UNITS) {
    writeUnitSource(pd, unit, 2);
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  return pd;
}

export function snapshots(pd: string): string {
  return join(recordDir(pd)!, ".aidlc-engine", "source-review", STAGE);
}

export function copies(pd: string): string[] {
  return readdirSync(snapshots(pd)).filter((name) => name.startsWith("baseline-"));
}

// The teammate's machine: AI-DLC's own ignored copies are not here, and the
// person's own ignored .env is. Returns the copies it took away.
export function teammate(pd: string): Map<string, Buffer> {
  const taken = new Map(copies(pd).map((name) => [name, readFileSync(join(snapshots(pd), name))]));
  for (const name of taken.keys()) rmSync(join(snapshots(pd), name));
  writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
  return taken;
}

// Back on the first machine after the teammate's landing: its own copies, none
// of the teammate's, and no .env.
export function firstMachine(pd: string, own: Map<string, Buffer>): void {
  for (const name of copies(pd)) rmSync(join(snapshots(pd), name));
  for (const [name, bytes] of own) writeFileSync(join(snapshots(pd), name), bytes);
  rmSync(join(pd, ".env"));
}

export function land(pd: string, unit: string): Run {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", "squash", "--project-dir", pd,
  ]);
}

// How many times the line reaches the person: the merge's notices and the
// steps' change notices (the merge's stderr note repeats its own notices).
export function said(runs: Run[]): number {
  return runs.reduce((count, run) => count + run.out.split(LINE).length - 1, 0);
}

export function kept(pd: string): AuditShardEvent[] {
  return readAuditShardEvents(pd).filter((row) =>
    row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "swarm-batch");
}

export function landed(pd: string, unit: string): string {
  const row = readAuditShardEvents(pd).filter((event) =>
    event.event === "SWARM_SOURCE_MERGED" && auditBlockField(event.block, "Unit name") === unit).at(-1)!;
  return auditBlockField(row.block, "Source Fingerprint")!;
}

// The row is this rule's: kept against the landing before it, never against the
// stage-start record, whose rule says the same line.
export function keptAfter(row: AuditShardEvent, unit: string | null, recorded: string): void {
  expect(auditBlockField(row.block, "Unit")).toBe(unit);
  expect(auditBlockField(row.block, "Recorded")).toBe(recorded);
  expect(auditBlockField(row.block, "Details")).toBe(LINE);
}

export function report(pd: string, result: string, extra: string[] = []): Run & { kind: string; message?: string } {
  const run = runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", [
    "report", "--stage", STAGE, "--result", result, ...extra, "--project-dir", pd,
  ]);
  const parsed = JSON.parse(run.out.trim().split(/\r?\n/).at(-1)!) as { kind: string; message?: string };
  return { ...run, ...parsed };
}

export function checkpoint(pd: string, action: string, extra: string[] = []): Run {
  return ok(runCheckpointTool(pd, "tools/aidlc-bolt.ts", [
    "swarm-checkpoint", "--action", action, "--batch", "1", "--units", UNITS.join(","), "--session", "batch",
    ...extra, "--project-dir", pd,
  ]));
}

// The person sends Code Generation back at its gate, and alpha's revised plan
// is approved in the new attempt.
export function sentBack(pd: string): void {
  const rejected = runCheckpointTool(pd, "tools/aidlc-state.ts", [
    "reject", STAGE, "--feedback", "Revise alpha", "--project-dir", pd,
  ], undefined, { ...ISOLATED_GIT_ENV, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" });
  ok(rejected);
  const boundary = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === boundary) {}
  publish(pd, ["alpha"]);
  approvePlan(pd, "alpha", "revised");
}

// The same, and alpha is built again in the new attempt: prepared, checked,
// reviewed, finalized.
export function sentBackAndRevised(pd: string): void {
  sentBack(pd);
  ok(prepare(pd, ["alpha"]));
  writeUnitSource(pd, "alpha", 5);
  ok(swarm(pd, ["check", "alpha"]));
  reviewRevisedSource(pd, "alpha");
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]));
}

export function priorAggregate(pd: string): string {
  const row = readAuditShardEvents(pd).filter((event) => event.event === "GATE_REJECTED").at(-1)!;
  return auditBlockField(row.block, "Prior Accepted Source Fingerprint")!;
}

// The person approves the batch and Code Generation; every step's output.
// `beforeApproval` runs between the approval question and the approval.
export function completes(pd: string, beforeApproval?: () => void): Run[] {
  const asked = checkpoint(pd, "ask");
  humanChoice(pd, "Approve", "batch");
  const approved = checkpoint(pd, "approve", ["--user-input", "Approve"]);
  expect(JSON.parse(approved.out).approved).toBe(true);
  const shown = report(pd, "awaiting-approval");
  expect(shown.kind, shown.message).not.toBe("error");
  beforeApproval?.();
  humanChoice(pd, "Approve", "stage");
  const done = report(pd, "approved", ["--user-input", "Approve"]);
  expect(done.kind, done.message).not.toBe("error");
  expect(readFileSync(seededStateFile(pd), "utf-8")).toContain("- [x] code-generation");
  return [asked, approved, shown, done];
}

// What the next batch's prepare says when it refuses: the plan's approval is
// asked for again.
export const REFUSED = "prepare source preflight failed before creating worktrees: Parent source has changed since " +
  "Plan Approval or cannot be bound. Re-present and approve the plan against the current parent source.";

// Batch 1 (alpha, beta) built side by side and landed on the first machine, in a
// project whose .gitignore lists .env; the later batch's plan approved there
// before batch 1 was built, or after it landed. `made`: another project shape
// (records committed, or the Units' code in a repository of several), its plans
// approved as fixtureWithSource's are.
export function landedBatch(policy: string, approved: "before" | "after", made?: () => string): string {
  const pd = made?.() ?? fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "\n.env\n"), UNITS, policy);
  if (approved === "before") {
    publish(pd, ["later"]);
    approvePlan(pd, "later");
  }
  publish(pd, UNITS);
  ok(prepare(pd, UNITS));
  for (const unit of UNITS) {
    writeUnitSource(pd, unit, 2);
    // In a repository of several, the worker writes the stage's documents in its
    // worktree, as the swarm protocol has it; a project's own worktree has them.
    if (intentRepos(pd).length > 0) {
      cpSync(codeGenerationRecordDir(pd, unit), codeGenerationRecordDir(wt(pd, unit), unit), { recursive: true, force: false });
    }
    ok(swarm(pd, ["check", unit]));
    reviewRevisedSource(pd, unit);
  }
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
  for (const unit of UNITS) ok(land(pd, unit));
  if (approved === "after") {
    publish(pd, ["later"]);
    approvePlan(pd, "later");
  }
  return pd;
}

// A machine where none of AI-DLC's own ignored copies are (the stage start's,
// each approval's and each landing's lists, the approval receipts), as on a
// clone; with `env`, the person's own ignored .env is.
export function elsewhere(pd: string, env = true): void {
  for (const name of readdirSync(snapshots(pd))) rmSync(join(snapshots(pd), name));
  const receipts = join(pd, "aidlc", ".aidlc-sessions", "plan-approval");
  if (existsSync(receipts)) rmSync(receipts, { recursive: true, force: true });
  if (env) writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
}

// The person's own change, committed in the main checkout.
export function personCommits(pd: string, path = "src/other.ts"): void {
  writeFileSync(join(pd, path), "export const other = 1;\n");
  git(pd, ["add", path]);
  git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", "the person's own change"]);
}

// The later batch's prepare, and the lines its start says.
export function prepareLater(pd: string, extra: string[] = []): Run & { notices: string[] } {
  publish(pd, ["later"]);
  const run = swarm(pd, ["prepare", "--batch", "2", "--units", "later", "--base", "main", ...extra]);
  return { ...run, notices: run.code === 0 ? (JSON.parse(run.out).change_notices ?? []) : [] };
}

// The error a refused prepare prints, its last line.
export function refusal(run: Run): string {
  return (JSON.parse(run.err.trim().split(/\r?\n/).at(-1)!) as { error: string }).error;
}

// Code Generation's start, recorded when it says what moved since the approval.
export function startRows(pd: string): AuditShardEvent[] {
  return readAuditShardEvents(pd).filter((row) =>
    row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "plan-approval");
}
