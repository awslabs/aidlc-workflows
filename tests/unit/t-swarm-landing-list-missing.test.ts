// covers: subcommand:aidlc-worktree:merge, audit:CHANGE_ACCEPTED
//
// A teammate carries on Code Generation's Units on their own machine after a
// Unit landed on another one. AI-DLC's own copy of the list of files that
// landing left is not here (it is kept in the folder Git ignores), and their
// project holds a file Git ignores of their own (a .env). The next landing, the
// first one after Code Generation is sent back, which reads that list through
// the gate's record of the send-back, and the stage's completion treat that
// list as they treat the stage-start record that is not here: the work carries
// on under every Guard Policy, the one line is said where that machine could
// not check, recorded at the batch checkpoint against the landing before, and
// the batch and the stage complete. A list that is here and does not read back
// is compared as before.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AuditShardEvent, auditBlockField, boltSlugForUnit, readAuditShardEvents, recordDir,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { seedBoltDagBatches, seededStateFile } from "../harness/fixtures.ts";
import {
  approvePlan, cleanupCheckpointFixtures, fixtureWithSource, humanChoice, ISOLATED_GIT_ENV, prepare, publish,
  reviewRevisedSource, runCheckpointTool, STAGE, swarm, writeUnitSource,
} from "../harness/swarm-checkpoint.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

type Run = { code: number | null; out: string; err: string };
const LINE = "I couldn't check whether anything else in your project changed during Code Generation, so I carried on without that check.";
const UNITS = ["alpha", "beta"];

function ok(run: Run): Run {
  expect(run.code, `${run.out}\n${run.err}`).toBe(0);
  return run;
}

// Both Units built, checked, reviewed and finalized side by side, as one batch,
// in a project whose .gitignore lists .env from the start.
function converged(policy: string): string {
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

function snapshots(pd: string): string {
  return join(recordDir(pd)!, ".aidlc-engine", "source-review", STAGE);
}

function copies(pd: string): string[] {
  return readdirSync(snapshots(pd)).filter((name) => name.startsWith("baseline-"));
}

// The teammate's machine: AI-DLC's own ignored copies are not here, and the
// person's own ignored .env is. Returns the copies it took away.
function teammate(pd: string): Map<string, Buffer> {
  const taken = new Map(copies(pd).map((name) => [name, readFileSync(join(snapshots(pd), name))]));
  for (const name of taken.keys()) rmSync(join(snapshots(pd), name));
  writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
  return taken;
}

// Back on the first machine after the teammate's landing: its own copies, none
// of the teammate's, and no .env.
function firstMachine(pd: string, own: Map<string, Buffer>): void {
  for (const name of copies(pd)) rmSync(join(snapshots(pd), name));
  for (const [name, bytes] of own) writeFileSync(join(snapshots(pd), name), bytes);
  rmSync(join(pd, ".env"));
}

function land(pd: string, unit: string): Run {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", "squash", "--project-dir", pd,
  ]);
}

// How many times the line reaches the person: the merge's notices and the
// steps' change notices (the merge's stderr note repeats its own notices).
function said(runs: Run[]): number {
  return runs.reduce((count, run) => count + run.out.split(LINE).length - 1, 0);
}

function kept(pd: string): AuditShardEvent[] {
  return readAuditShardEvents(pd).filter((row) =>
    row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "swarm-batch");
}

function landed(pd: string, unit: string): string {
  const row = readAuditShardEvents(pd).filter((event) =>
    event.event === "SWARM_SOURCE_MERGED" && auditBlockField(event.block, "Unit name") === unit).at(-1)!;
  return auditBlockField(row.block, "Source Fingerprint")!;
}

// The row is this rule's: kept against the landing before it, never against the
// stage-start record, whose rule says the same line.
function keptAfter(row: AuditShardEvent, unit: string | null, recorded: string): void {
  expect(auditBlockField(row.block, "Unit")).toBe(unit);
  expect(auditBlockField(row.block, "Recorded")).toBe(recorded);
  expect(auditBlockField(row.block, "Details")).toBe(LINE);
}

function report(pd: string, result: string, extra: string[] = []): Run & { kind: string; message?: string } {
  const run = runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", [
    "report", "--stage", STAGE, "--result", result, ...extra, "--project-dir", pd,
  ]);
  const parsed = JSON.parse(run.out.trim().split(/\r?\n/).at(-1)!) as { kind: string; message?: string };
  return { ...run, ...parsed };
}

function checkpoint(pd: string, action: string, extra: string[] = []): Run {
  return ok(runCheckpointTool(pd, "tools/aidlc-bolt.ts", [
    "swarm-checkpoint", "--action", action, "--batch", "1", "--units", UNITS.join(","), "--session", "batch",
    ...extra, "--project-dir", pd,
  ]));
}

// The person sends Code Generation back at its gate, and alpha is built again
// in the new attempt: planned, approved, prepared, checked, reviewed, finalized.
function sentBackAndRevised(pd: string): void {
  const rejected = runCheckpointTool(pd, "tools/aidlc-state.ts", [
    "reject", STAGE, "--feedback", "Revise alpha", "--project-dir", pd,
  ], undefined, { ...ISOLATED_GIT_ENV, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" });
  ok(rejected);
  const boundary = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === boundary) {}
  publish(pd, ["alpha"]);
  approvePlan(pd, "alpha", "revised");
  ok(prepare(pd, ["alpha"]));
  writeUnitSource(pd, "alpha", 5);
  ok(swarm(pd, ["check", "alpha"]));
  reviewRevisedSource(pd, "alpha");
  ok(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]));
}

function priorAggregate(pd: string): string {
  const row = readAuditShardEvents(pd).filter((event) => event.event === "GATE_REJECTED").at(-1)!;
  return auditBlockField(row.block, "Prior Accepted Source Fingerprint")!;
}

// The person approves the batch and Code Generation; every step's output.
// `beforeApproval` runs between the approval question and the approval.
function completes(pd: string, beforeApproval?: () => void): Run[] {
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

describe("a teammate's machine has no copy of the last landing's list of files, and an ignored .env of its own", () => {
  for (const policy of ["strict", "off"]) {
    test(`${policy}: the next Unit lands with one line, and the batch and the stage complete with nothing more said`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      teammate(pd);
      const next = ok(land(pd, "beta"));
      expect(next.err).toContain(`note: ${LINE}`);
      expect(next.err).not.toContain("during the build");
      const runs = [next, ...completes(pd)];
      expect(said(runs)).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], "beta", landed(pd, "alpha"));
    });
  }

  for (const policy of ["strict", "off"]) {
    test(`${policy}: the stage completes on a machine where none of the Units landed, with one line`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      ok(land(pd, "beta"));
      teammate(pd);
      const runs = completes(pd);
      expect(runs.map((run) => run.out).join("\n")).not.toContain("Kept them.");
      expect(said(runs)).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], null, landed(pd, "beta"));
    });
  }

  // The person runs their app between the approval question and the approval,
  // and a file Git ignores changes there.
  test("strict: a file Git ignores that changes before the approval does not say the line again", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    ok(land(pd, "beta"));
    teammate(pd);
    const runs = completes(pd, () => writeFileSync(join(pd, ".env"), "LOCAL_PORT=3001\n"));
    expect(said(runs)).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(1);
    keptAfter(rows[0], null, landed(pd, "beta"));
    expect(auditBlockField(rows[0].block, "Current")).toBe("(not checked)");
  });

  // The first machine reads the teammate's landing as every machine does, and
  // has no copy of the list that landing left either.
  test("strict: back on the first machine after the teammate's landing, the stage completes with one line there", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    const own = teammate(pd);
    expect(said([ok(land(pd, "beta"))])).toBe(1);
    firstMachine(pd, own);
    expect(said(completes(pd))).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(2);
    keptAfter(rows[0], "beta", landed(pd, "alpha"));
    keptAfter(rows[1], null, landed(pd, "beta"));
  });

  // After the send-back the revised Unit's landing opens from the last landing
  // of the attempt before, read through the gate's record of the send-back.
  for (const policy of ["strict", "off"]) {
    test(`${policy}: after Code Generation is sent back, the revised Unit lands with one line`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      ok(land(pd, "beta"));
      sentBackAndRevised(pd);
      teammate(pd);
      const revised = ok(land(pd, "alpha"));
      expect(revised.err).toContain(`note: ${LINE}`);
      expect(revised.err).not.toContain("during the build");
      expect(said([revised])).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], "alpha", priorAggregate(pd));
    });
  }

  // The person's own pre-commit hook refuses the landing; they fix it and run
  // the same merge again, which finishes the landing it staged.
  test("off: a next landing the person's hook refused finishes with the one line, recorded once", () => {
    const pd = converged("off");
    ok(land(pd, "alpha"));
    teammate(pd);
    const hook = join(pd, ".git", "hooks", "pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'lint: refused by the person' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const refused = land(pd, "beta");
    expect(JSON.parse(refused.out).status, refused.err).toBe("commit-refused");
    rmSync(hook);
    const finished = ok(land(pd, "beta"));
    expect(said([finished])).toBe(1);
    expect(said([refused, finished])).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(1);
    keptAfter(rows[0], "beta", landed(pd, "alpha"));
  });
});

describe("the last landing's list is here and does not read back", () => {
  // Only the list the alpha landing left: the stage-start record still reads.
  function changeList(pd: string): void {
    const listing = auditBlockField(readAuditShardEvents(pd).filter((event) =>
      event.event === "SWARM_SOURCE_MERGED").at(-1)!.block, "Source Listing")!;
    writeFileSync(join(snapshots(pd), `baseline-${listing.slice("sha256:".length, "sha256:".length + 12)}.tsv`), "workspace\nnot the listing it was\n");
    writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
  }

  test("strict: the next landing stops as before", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    changeList(pd);
    const refused = land(pd, "beta");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.err.trim().split(/\r?\n/).at(-1)!).error).toBe(
      "[slug=beta] refusing to merge: the main checkout source changed after the previous reviewed-source merge. " +
        "Those are the person's own changes, so they decide: keep them (with their go-ahead, set Guard Policy relaxed " +
        "for this piece of work) or undo them themselves; then run the merge again.",
    );
    expect(kept(pd)).toHaveLength(0);
  });

  test("off: the next landing lands and says the main checkout changed, as before", () => {
    const pd = converged("off");
    ok(land(pd, "alpha"));
    changeList(pd);
    const next = ok(land(pd, "beta"));
    expect(JSON.parse(next.out.trim().split(/\r?\n/).at(-1)!).notices).toEqual([
      "The main checkout changed during the build; kept it and merged unit beta.",
    ]);
    expect(said([next])).toBe(0);
  });
});
