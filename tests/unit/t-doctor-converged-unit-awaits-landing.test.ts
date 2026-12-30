// covers: subcommand:aidlc-utility:doctor
//
// A Unit built side by side that converged waits for its landing in its own
// worktree, out of Bolt Refs: doctor's checks 1 and 3 count it as waiting, never
// as an orphan to discard, and keep calling a worktree that cannot land one.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { boltSlugForUnit } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  CHECK, ISOLATED_GIT_ENV, STAGE, cleanupCheckpointFixtures, fixture, nativeCheckpointRevision, reviewRevisedSource,
  runCheckpointTool, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import { AIDLC_SRC, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const UNIT = "alpha";
// The two rows for one waiting Unit, and what the fix line of another
// worktree's row adds about it.
const waiting = (name: string): string[] => [
  `Orphan worktrees: 0 (1 converged, awaiting landing: ${name})`,
  `Orphan state files: 0 (1 converged, awaiting landing: ${name})`,
];
const BESIDE_AN_ORPHAN = "";

function land(pd: string) {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(UNIT), "--target", "main", "--strategy", "squash", "--project-dir", pd,
  ]);
}

// Builds a prepared Unit, reviews it and finalizes it; nothing lands.
function converge(pd: string, unit: string, value: number): void {
  writeUnitSource(pd, unit, value);
  const checked = swarm(pd, ["check", unit]);
  expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
  reviewRevisedSource(pd, unit, [`src/${unit}.ts`]);
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", unit, "--claimed", unit]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
}

function converged(unit = UNIT): string {
  const pd = fixture([unit], CHECK, false, null);
  const prepared = swarm(pd, ["prepare", "--batch", "1", "--units", unit, "--base", "main"]);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  converge(pd, unit, 2);
  return pd;
}

function doctorRows(pd: string): string[] {
  const result = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", pd], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: pd,
    env: { ...ISOLATED_GIT_ENV, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
    stdout: "pipe",
    stderr: "pipe",
  });
  return `${result.stdout}${result.stderr}`.split("\n");
}

// Doctor's two rows on orphans, each from its label on, with its fix line when
// it has one.
function orphanRows(pd: string): string[] {
  const rows = doctorRows(pd);
  return rows.flatMap((row, at) => {
    const label = /Orphan (?:worktrees|state files): .*$/.exec(row)?.[0].trimEnd();
    if (label === undefined) return [];
    const fix = /^\s+fix: (.*)$/.exec(rows[at + 1] ?? "")?.[1].trimEnd();
    return fix === undefined ? [label] : [label, fix];
  });
}

describe("doctor on a Unit that converged and waits to land", () => {
  test("it is counted as waiting in both rows, and is gone from them once it landed", () => {
    const pd = converged();
    expect(orphanRows(pd)).toEqual(waiting(basename(wt(pd))));
    const landed = land(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(orphanRows(pd)).toEqual(["Orphan worktrees: 0 observed", "Orphan state files: 0 observed"]);
  });

  test("a Unit whose name is no Bolt slug is counted by the slug of its worktree", () => {
    const pd = converged("Pay_Core");
    expect(boltSlugForUnit("Pay_Core")).not.toBe("Pay_Core");
    expect(orphanRows(pd)).toEqual(waiting(basename(wt(pd, "Pay_Core"))));
  });

  test("a Unit that landed, was sent back and converged again is waiting: its first landing does not count", () => {
    const pd = nativeCheckpointRevision([UNIT], false);
    converge(pd, UNIT, 3);
    expect(orphanRows(pd)).toEqual(waiting(basename(wt(pd))));
  });

  // The merge writes WORKTREE_MERGED before it lands anything.
  test("a landing the person's pre-commit hook refused has not landed: the Unit is waiting, and lands once the hook lets it", () => {
    const pd = converged();
    const hooks = join(pd, ".git", "hooks");
    const hook = join(hooks, "pre-commit");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'not on a Friday' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const refused = land(pd);
    expect(refused.code, `${refused.out}\n${refused.err}`).toBe(1);
    expect(refused.out).toContain('"commit-refused"');
    expect(existsSync(wt(pd))).toBe(true);
    expect(orphanRows(pd)).toEqual(waiting(basename(wt(pd))));
    rmSync(hook);
    const landed = land(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(orphanRows(pd)).toEqual(["Orphan worktrees: 0 observed", "Orphan state files: 0 observed"]);
  });

  test("a row whose Unit name is no Unit name matches nothing, and the check still answers", () => {
    const pd = converged();
    appendAuditEntry("SWARM_UNIT_CONVERGED", { "Batch number": "1", "Unit name": "../not a unit", Stage: STAGE }, pd);
    expect(orphanRows(pd)).toEqual(waiting(basename(wt(pd))));
  });

  test("an orphan beside it is the only one named, with nothing said to discard the waiting Unit", () => {
    const pd = converged();
    const ghost = basename(wt(pd, "ghost"));
    mkdirSync(wt(pd, "ghost"), { recursive: true });
    const [label, fix, stateFiles] = orphanRows(pd);
    expect(label).toBe(`Orphan worktrees: 1 drift - ${ghost}`);
    expect(fix).toStartWith(`1 unmatched (no audit trail): ${ghost}. Inspect the owning intent, then remove via '`);
    expect(fix).toEndWith(`worktree discard --slug <slug> --intent <record> --space <space>'.${BESIDE_AN_ORPHAN}`);
    expect(stateFiles).toBe(waiting(basename(wt(pd)))[1]);
  });
});

describe("doctor on a converged Unit's worktree that is not waiting to land", () => {
  const orphan = (pd: string): void => {
    const name = basename(wt(pd));
    const rows = orphanRows(pd);
    expect(rows[0]).toBe(`Orphan worktrees: 1 drift - ${name}`);
    expect(rows[1]).toStartWith(`1 unmatched (no audit trail): ${name}.`);
    expect(rows[2]).toBe(`Orphan state files: 1 drift - ${name}`);
  };

  test("the stage was started over: its landing is refused, so it is an orphan", () => {
    const pd = converged();
    appendAuditEntry("STAGE_STARTED", { Stage: STAGE }, pd);
    orphan(pd);
    const refused = land(pd);
    expect(refused.code).toBe(1);
    expect(`${refused.out}${refused.err}`).toContain("this convergence belongs to a stale stage attempt");
  });

  test("the work moved on to another stage: its landing is refused, so it is an orphan", () => {
    const pd = converged();
    const state = readFileSync(seededStateFile(pd), "utf-8");
    const moved = state.replace("- **Current Stage**: code-generation", "- **Current Stage**: build-and-test");
    expect(moved).not.toBe(state);
    writeFileSync(seededStateFile(pd), moved);
    orphan(pd);
  });

  test("it was discarded and its folder stayed: it keeps its own words", () => {
    const pd = converged();
    appendAuditEntry("WORKTREE_DISCARDED", { "Bolt slug": boltSlugForUnit(UNIT), "Worktree path": wt(pd), Reason: "agent-discard" }, pd);
    const rows = orphanRows(pd);
    expect(rows[0]).toBe(`Orphan worktrees: 1 drift - ${basename(wt(pd))}`);
    expect(rows[1]).toStartWith(`1 cleanup-orphan (merge/discard landed, dir persists): ${basename(wt(pd))}.`);
    expect(rows.join("\n")).not.toContain("awaiting landing");
  });

  // The one sign of a landing that could not write SWARM_SOURCE_MERGED.
  test("a landing that could not be cleaned up keeps its own words, with no other row to say that it landed", () => {
    const pd = converged();
    appendAuditEntry("ERROR_LOGGED", {
      Tool: "aidlc-worktree", Command: "aidlc-worktree merge",
      Error: `[slug=${boltSlugForUnit(UNIT)}] [merge-succeeded:0123abc] post-merge source authority emission failed`,
    }, pd);
    const rows = orphanRows(pd);
    expect(rows[0]).toBe(`Orphan worktrees: 1 drift - ${basename(wt(pd))}`);
    expect(rows[1]).toStartWith(`1 cleanup-orphan (merge/discard landed, dir persists): ${basename(wt(pd))}.`);
    expect(rows.join("\n")).not.toContain("awaiting landing");
  });
});
