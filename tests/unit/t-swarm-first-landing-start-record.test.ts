// covers: subcommand:aidlc-worktree:merge, audit:CHANGE_ACCEPTED
//
// The record of what Code Generation started from cannot be read on this
// machine when the swarm lands an attempt's first reviewed Unit. The landing
// follows the rule stage completion keeps for that record: a copy that is not
// here (a fresh clone, a teammate's machine) is said once and the work carries
// on, under every Guard Policy; one that is here and does not match, or that
// could not be taken, carries on under relaxed or off, and under strict stops
// naming the steps that work there: a restart, which takes the snapshot again
// (over a damaged one, with nothing changed since, the same one goes back),
// and going ahead without the check. It is never said as a change of the
// person's, the next Unit's landing, the batch checkpoint and the stage's
// completion do not say it again, and the stage completes. A first Unit that
// landed where the record was read stands where its copy is lost: the next Unit
// lands and the stage completes there, with nothing said.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  auditBlockField, boltSlugForUnit, currentStageSourceBaseline, currentSwarmSourceMergeChain, getField,
  readAuditShardEvents, recordDir,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { seedBoltDagBatches, seededStateFile } from "../harness/fixtures.ts";
import {
  CHECK, cleanupCheckpointFixtures, fixture, humanChoice, ISOLATED_GIT_ENV, nextDirective, plan, prepare,
  reviewRevisedSource, runCheckpointTool, STAGE, swarm, writeUnitSource,
} from "../harness/swarm-checkpoint.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

type Run = { code: number | null; out: string; err: string };
const LINE = "I couldn't check whether anything else in your project changed during Code Generation, so I carried on without that check.";
// What the merge says when strict holds it: the person's sentence, then the
// agent's step for going ahead without the check.
const DAMAGED = "I can't merge the alpha Unit yet: your project is set to check first whether anything else in it changed, " +
  "and I can't do that check, because I have no usable snapshot of your project from before Code Generation started. " +
  "You can restart Code Generation (/aidlc --stage code-generation) so I take a new one, or tell me to go ahead without " +
  "the check for this piece of work.";
const NOT_TAKEN = "I can't merge the alpha Unit yet: your project is set to check first whether anything else in it changed, " +
  "and I can't do that check, because I couldn't take a snapshot of your project before Code Generation started. " +
  "You can restart Code Generation (/aidlc --stage code-generation) so I can take one, or tell me to go ahead without " +
  "the check for this piece of work.";
const GO_AHEAD_STEP = "If they tell you to go ahead without it, run `";
const SETTER = " engine config set guard-policy relaxed --message <id>` with <id> the message they said it in, then run the merge again.";
const UNITS = ["alpha", "beta"];

function ok(run: Run): Run {
  expect(run.code, `${run.out}\n${run.err}`).toBe(0);
  return run;
}

// Both Units built, checked, reviewed and finalized side by side, as one batch.
function converged(policy: string): string {
  const pd = fixture(UNITS, CHECK, false, null, policy);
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

function baselines(pd: string): string[] {
  const dir = join(recordDir(pd)!, ".aidlc-engine", "source-review", STAGE);
  return readdirSync(dir).filter((name) => name.startsWith("baseline-")).map((name) => join(dir, name));
}

// What a fresh clone or a teammate's machine has: the audit names the record,
// and AI-DLC's own ignored copy of it is not here.
function lose(pd: string): void {
  for (const path of baselines(pd)) rmSync(path);
}

function change(pd: string): void {
  for (const path of baselines(pd)) writeFileSync(path, "workspace\nnot the listing it was\n");
}

// The record could not be taken when the work started (the walk failed then).
function unbindable(pd: string): void {
  const dir = join(recordDir(pd)!, "audit");
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/(\*\*Source Baseline\*\*: )sha256:[0-9a-f]+/g, "$1unbindable"));
  }
}

// The start snapshot changed by hand, or a folder in its place; its own bytes,
// by path, to compare after.
function damage(pd: string, way: "changed" | "folder"): Map<string, Buffer> {
  const kept = new Map(baselines(pd).map((path) => [path, readFileSync(path)]));
  for (const path of kept.keys()) {
    if (way === "changed") writeFileSync(path, "workspace\nnot the listing it was\n");
    else {
      rmSync(path);
      mkdirSync(path);
    }
  }
  return kept;
}

// The restart `/aidlc --stage code-generation` runs (the jump it names), the
// step after it, and the same merge again: the steps of the loop a damaged
// start snapshot held a person in.
function restartThenMerge(pd: string) {
  const asked = ok(runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", ["next", "--stage", STAGE, "--project-dir", pd]));
  const jump = /aidlc-jump\.ts (execute [^`]+)`/.exec(asked.out);
  expect(jump, asked.out).not.toBeNull();
  const restarted = runCheckpointTool(pd, "tools/aidlc-jump.ts", [...jump![1].split(" "), "--project-dir", pd]);
  const next = nextDirective(pd) as { kind: string; ask_type?: string };
  const again = land(pd, "alpha");
  return {
    restarted: restarted.code,
    next: `${next.kind}${next.ask_type ? ` ${next.ask_type}` : ""}`,
    start: currentStageSourceBaseline(pd, STAGE, true).state,
    heldAgain: again.err.includes("no usable snapshot"),
  };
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

function unchecked(pd: string) {
  return readAuditShardEvents(pd).filter((row) =>
    row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "swarm-batch" &&
    auditBlockField(row.block, "Recorded") === "(stage start unavailable)");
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

// Both Units land, then the person approves the batch and Code Generation;
// every step's output, for the count. `between` runs after the first landing.
function landsAndCompletes(pd: string, between?: () => void): Run[] {
  const runs = UNITS.map((unit, index) => {
    const run = ok(land(pd, unit));
    if (index === 0) between?.();
    return run;
  });
  for (const run of runs) expect(run.err).not.toContain("during the build");
  expect(nextDirective(pd)).toMatchObject({
    kind: "run-stage", swarm_checkpoint: { batch: 1, units: UNITS, ready: true, approved: false },
  });
  runs.push(checkpoint(pd, "ask"));
  humanChoice(pd, "Approve", "batch");
  const approved = checkpoint(pd, "approve", ["--user-input", "Approve"]);
  expect(JSON.parse(approved.out).approved).toBe(true);
  const shown = report(pd, "awaiting-approval");
  expect(shown.kind, shown.message).not.toBe("error");
  humanChoice(pd, "Approve", "stage");
  const done = report(pd, "approved", ["--user-input", "Approve"]);
  expect(done.kind, done.message).not.toBe("error");
  expect(readFileSync(seededStateFile(pd), "utf-8")).toContain("- [x] code-generation");
  return [...runs, approved, shown, done];
}

// The project is past the size it can be read to, now as when the stage started.
describe("the plans of Units built side by side, in a project that cannot all be read", () => {
  const next = (pd: string): string => runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", ["next", "--project-dir", pd], undefined,
    { ...ISOLATED_GIT_ENV, AIDLC_UNATTENDED: "0", AIDLC_TEST_SOURCE_MAX_ENTRIES: "40" }).out;
  /** Both plans approved, and a folder that takes the project past the size. */
  function tooLarge(): string {
    const pd = fixture(UNITS, CHECK, false, null, "strict");
    seedBoltDagBatches(pd, [UNITS]);
    mkdirSync(join(pd, "data"), { recursive: true });
    for (let at = 0; at < 60; at++) writeFileSync(join(pd, "data", `${at}.bin`), "x\n");
    return pd;
  }
  const FIRST = "One thing first: I couldn't take a snapshot of your project before Code Generation started, so before I merge the first Unit " +
    "I'll have to ask you to restart Code Generation";

  test("strict: the first merge will stop, and they hear so before they decide to build", () => {
    const pd = tooLarge();
    const before = next(pd);
    expect(before).toContain("Most of what it met is in data (60 files)");
    expect(before).not.toContain("One thing first");
    unbindable(pd);
    expect(next(pd)).toContain(`${FIRST}, or to go ahead without that check. If you want it built anyway`);
  });

  test("a strict their team set: going ahead without the check is no way of theirs, and is not offered", () => {
    const pd = tooLarge();
    unbindable(pd);
    const org = join(pd, "aidlc", "spaces", "default", "memory", "org.md");
    writeFileSync(org, readFileSync(org, "utf-8").replace("## Guard Policy\n", "## Guard Policy\n\nMode: strict\n"));
    expect(next(pd)).toContain(`${FIRST}. If you want it built anyway`);
  });
});

describe("the record of what the stage started from is not on this machine", () => {
  for (const policy of ["strict", "off"]) {
    test(`${policy}: the first Unit lands with one line, the next with none, and the stage completes`, () => {
      const pd = converged(policy);
      lose(pd);
      const runs = landsAndCompletes(pd);
      expect(runs[0].err).toContain(`note: ${LINE}`);
      expect(said([runs[1]])).toBe(0);
      expect(said(runs)).toBe(1);
      expect(unchecked(pd)).toHaveLength(1);
    });
  }

  // The person's own pre-commit hook refuses the first landing; they fix it and
  // run the same merge again, which finishes the landing it staged.
  test("off: a first landing the person's hook refused finishes with the one line, recorded once", () => {
    const pd = converged("off");
    lose(pd);
    const hook = join(pd, ".git", "hooks", "pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'lint: refused by the person' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const refused = land(pd, "alpha");
    expect(JSON.parse(refused.out).status, refused.err).toBe("commit-refused");
    expect(said([refused])).toBe(0);
    rmSync(hook);
    const runs = landsAndCompletes(pd);
    expect(said([runs[0]])).toBe(1);
    expect(said([refused, ...runs])).toBe(1);
    expect(unchecked(pd)).toHaveLength(1);
  });

  // A teammate pulls work whose first Unit landed where the record was read,
  // and carries on on a machine with no copy of it.
  for (const policy of ["strict", "off"]) {
    test(`${policy}: after a first landing where the record was read, the next Unit lands where it is lost and the stage completes`, () => {
      const pd = converged(policy);
      const runs = landsAndCompletes(pd, () => lose(pd));
      expect(said(runs)).toBe(0);
      expect(unchecked(pd)).toHaveLength(0);
    });
  }

  // A teammate's machine that has the record reads the same chain.
  test("the landed chain stands on a machine that reads the record, or another where it changed", () => {
    const pd = converged("strict");
    const kept = new Map(baselines(pd).map((path) => [path, readFileSync(path)]));
    lose(pd);
    ok(land(pd, "alpha"));
    for (const [path, bytes] of kept) writeFileSync(path, bytes);
    expect(currentStageSourceBaseline(pd, STAGE, true).state).toBe("ready");
    expect(currentSwarmSourceMergeChain(pd, STAGE).state).toBe("ready");
    change(pd);
    expect(currentSwarmSourceMergeChain(pd, STAGE).state).toBe("ready");
  });
});

describe("the record is here but does not match, or could not be taken", () => {
  test("off: a changed record lands with the one line, and the stage completes", () => {
    const pd = converged("off");
    change(pd);
    const runs = landsAndCompletes(pd);
    expect(runs[0].err).toContain(`note: ${LINE}`);
    expect(said(runs)).toBe(1);
  });

  test("strict: a changed record stops naming both ways on that work, and Guard Policy relaxed then lands it", () => {
    const pd = converged("strict");
    change(pd);
    const refused = land(pd, "alpha");
    expect(refused.code).toBe(1);
    const stop = JSON.parse(refused.err.trim().split(/\r?\n/).at(-1)!).error as string;
    expect(stop).toBe(`[slug=alpha] ${DAMAGED} ${stop.slice(stop.indexOf(GO_AHEAD_STEP))}`);
    expect(stop).toContain(GO_AHEAD_STEP);
    expect(stop.endsWith(SETTER)).toBe(true);
    expect(stop).toContain("/aidlc --stage code-generation");
    expect(stop).not.toContain("refusing to merge");
    expect(unchecked(pd)).toHaveLength(0);
    humanChoice(pd, "set guard policy relaxed for this work", "relax");
    const asked = auditBlockField(readAuditShardEvents(pd).filter((row) => row.event === "HUMAN_TURN").at(-1)!.block, "Message Id")!;
    ok(runCheckpointTool(pd, "tools/aidlc-utility.ts", [
      "config-change", "--guard-policy", "relaxed", "--message", asked, "--project-dir", pd,
    ]));
    expect(getField(readFileSync(seededStateFile(pd), "utf-8"), "Guard Policy")).toBe("relaxed (set by you)");
    const runs = landsAndCompletes(pd);
    expect(runs[0].err).toContain(`note: ${LINE}`);
    expect(said([refused, ...runs])).toBe(1);
  });

  // Nothing changed since the snapshot was taken, so the restart's snapshot
  // belongs at the damaged one's own address: it is put back, the new attempt
  // asks for its plans again, sets the earlier attempt's Units aside, builds
  // them again, and the batch lands with the check and the stage completes.
  for (const way of ["changed", "folder"] as const) {
    test(`strict: over a ${way} snapshot with nothing changed since, the restart works and the stage completes`, () => {
      const pd = converged("strict");
      const kept = damage(pd, way);
      expect(land(pd, "alpha").code).toBe(1);
      expect(restartThenMerge(pd)).toEqual({ restarted: 0, next: "ask plan-approval", start: "ready", heldAgain: false });
      for (const [path, bytes] of kept) expect(readFileSync(path).equals(bytes)).toBe(true);
      for (const unit of UNITS) plan(pd, unit, "restart");
      humanChoice(pd, "approve all", "restart-plans");
      ok(runCheckpointTool(pd, "tools/aidlc-log.ts", [
        "answer", "--stage", STAGE, "--checkpoint", "plan-approval", "--details", "Approve all", "--project-dir", pd,
      ], undefined, { ...ISOLATED_GIT_ENV, AIDLC_SESSION_OVERRIDE: "restart-plans" }));
      expect(nextDirective(pd)).toMatchObject({ kind: "invoke-swarm", plan_approval: { status: "approved" } });
      for (const unit of UNITS) {
        ok(runCheckpointTool(pd, "tools/aidlc-bolt.ts", [
          "abort", "--name", unit, "--slug", boltSlugForUnit(unit), "--reason", "Code Generation restarted", "--discard",
          "--project-dir", pd,
        ]));
      }
      ok(prepare(pd, UNITS));
      for (const unit of UNITS) {
        writeUnitSource(pd, unit, 3);
        ok(swarm(pd, ["check", unit]));
        reviewRevisedSource(pd, unit);
      }
      ok(swarm(pd, ["finalize", "--batch", "1", "--units", UNITS.join(","), "--claimed", UNITS.join(",")]));
      const runs = landsAndCompletes(pd);
      expect(said(runs)).toBe(0);
      expect(unchecked(pd)).toHaveLength(0);
    });
  }

  test("off: a record that could not be taken lands with the one line, and the stage completes", () => {
    const pd = converged("off");
    unbindable(pd);
    const runs = landsAndCompletes(pd);
    expect(runs[0].err).toContain(`note: ${LINE}`);
    expect(said(runs)).toBe(1);
  });

  // The restart is the stage's own redo: a new record of where it starts, and
  // the new attempt asks for its plans again.
  test("strict: a record that could not be taken stops naming it, and the restart it names is accepted", () => {
    const pd = converged("strict");
    unbindable(pd);
    const refused = land(pd, "alpha");
    expect(refused.code).toBe(1);
    const stop = JSON.parse(refused.err.trim().split(/\r?\n/).at(-1)!).error as string;
    expect(stop).toBe(`[slug=alpha] ${NOT_TAKEN} ${stop.slice(stop.indexOf(GO_AHEAD_STEP))}`);
    expect(stop.endsWith(SETTER)).toBe(true);
    const restart = ok(runCheckpointTool(pd, "tools/aidlc-orchestrate.ts", ["next", "--stage", STAGE, "--project-dir", pd]));
    // The jump it names, whatever runtime flags come before the tool's path.
    const jump = /aidlc-jump\.ts (execute [^`]+)`/.exec(restart.out);
    expect(jump, restart.out).not.toBeNull();
    ok(runCheckpointTool(pd, "tools/aidlc-jump.ts", [...jump![1].split(" "), "--project-dir", pd]));
    expect(currentStageSourceBaseline(pd, STAGE, true).state).toBe("ready");
    expect(nextDirective(pd)).toMatchObject({ kind: "ask", ask_type: "plan-approval", stage: STAGE });
  });
});

// A memory layer of the project's space (org.md, team.md or project.md) holds
// strict: the stop names that file, and once it changes there the person's word
// lets the landing go ahead.
function lockIn(pd: string, layer: "team" | "project", mode: "strict" | null): void {
  const path = join(pd, "aidlc", "spaces", "default", "memory", `${layer}.md`);
  const text = readFileSync(path, "utf-8").replace(/\nMode: [a-z]+\n/, "\n");
  writeFileSync(path, mode === null ? text : text.replace("## Guard Policy\n", `## Guard Policy\n\nMode: ${mode}\n`));
}

function stopped(run: Run): string {
  expect(run.code).toBe(1);
  return JSON.parse(run.err.trim().split(/\r?\n/).at(-1)!).error as string;
}

describe("the team holds strict in the project's memory", () => {
  test("off underneath, a changed record: the stop names project.md, and the landing goes ahead once it changes", () => {
    const pd = converged("off (from scope feature)");
    lockIn(pd, "project", "strict");
    change(pd);
    expect(stopped(land(pd, "alpha"))).toBe(
      "[slug=alpha] I can't merge the alpha Unit yet: your project is set to check first whether anything else in it " +
        "changed, and I can't do that check, because I have no usable snapshot of your project from before Code " +
        "Generation started. You can restart Code Generation (/aidlc --stage code-generation) so I take a new one. " +
        "Your team set this in aidlc/spaces/default/memory/project.md; once they change it there, " +
        "tell me and I'll go ahead without the check. If they tell you their team changed it, run the merge again.",
    );
    lockIn(pd, "project", null);
    const runs = landsAndCompletes(pd);
    expect(runs[0].err).toContain(`note: ${LINE}`);
  });

  test("off underneath, a changed record with nothing changed since: the restart works there too", () => {
    const pd = converged("off (from scope feature)");
    lockIn(pd, "team", "strict");
    const kept = damage(pd, "changed");
    expect(stopped(land(pd, "alpha"))).toContain("aidlc/spaces/default/memory/team.md");
    expect(restartThenMerge(pd)).toEqual({ restarted: 0, next: "ask plan-approval", start: "ready", heldAgain: false });
    for (const [path, bytes] of kept) expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  test("strict underneath, no record taken: the stop names team.md and the restart, and the go-ahead lands it once it changes", () => {
    const pd = converged("strict (set by you)");
    lockIn(pd, "team", "strict");
    unbindable(pd);
    const stop = stopped(land(pd, "alpha"));
    expect(stop).toBe(
      "[slug=alpha] I can't merge the alpha Unit yet: your project is set to check first whether anything else in it " +
        "changed, and I can't do that check, because I couldn't take a snapshot of your project before Code Generation " +
        "started. You can restart Code Generation (/aidlc --stage code-generation) so I can take one. Your team set this " +
        "in aidlc/spaces/default/memory/team.md; once they change it there, tell me and I'll go ahead without the check. " +
        `If they tell you to go ahead once their team changed it, ${stop.slice(stop.indexOf("run `"))}`,
    );
    expect(stop.endsWith(SETTER)).toBe(true);
    lockIn(pd, "team", null);
    expect(stopped(land(pd, "alpha"))).toContain(`[slug=alpha] ${NOT_TAKEN} ${GO_AHEAD_STEP}`);
    humanChoice(pd, "they changed it, go ahead without the check", "relax");
    const asked = auditBlockField(readAuditShardEvents(pd).filter((row) => row.event === "HUMAN_TURN").at(-1)!.block, "Message Id")!;
    ok(runCheckpointTool(pd, "tools/aidlc.ts", ["engine", "config", "set", "guard-policy", "relaxed", "--message", asked, "--project-dir", pd]));
    const runs = landsAndCompletes(pd);
    expect(runs[0].err).toContain(`note: ${LINE}`);
  });
});
