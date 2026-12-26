// covers: subcommand:aidlc-unit:claim, subcommand:aidlc-worktree:create
//
// #4585.
// A Unit's approvals are recorded in the audit trail; the state file's Unit
// Progress table is the engine's projection of them, rewritten by later steps.
// When the person approves the main checkout's Unit and stops there ("mark it
// done, hold Build and Test"), then commits, main holds the table as it stood
// before that approval. A claim of a Unit that waits on it, made from a sibling
// worktree on a workspace with no remote, reads the table from main's commit
// and refuses with "<unit> waits on <dep>", though the record has the
// dependency approved and the status the person reads says it is done.
//
// The same holds for the walking skeleton: with the skeleton stance on, every
// Unit waits until the skeleton's row on main reads done, so a skeleton
// approved and committed the same way opens no claim at all.
//
// The claim reads each row as the record at main's commit has it: a cell the
// table shows open counts when its stage's gate is approved there (the one
// gate at the Unit's end, for a Unit walked unit-end). A Unit whose gate the
// record does not have approved still waits, and the refusal names the stage
// and the step that lets the claim pass.
//
// Mechanism: cli - spawns the shipped tools against a seeded team project with
// its remote removed, and a worktree the engine's worktree tool makes.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  UNIT,
  auditBlock,
  cleanupTempDirs,
  completeUnitOnMain,
  git,
  makeSeed,
  prepareCandidate,
  runMergeTool,
  unitProgressRow,
} from "../harness/team-unit-merge.ts";
import { AIDLC_SRC, seededAuditDir, seededStateFile } from "../harness/fixtures.ts";
import { deriveTeamUnitProgressModel } from "../../dist/claude/.claude/tools/aidlc-orchestrate.ts";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTempDirs);

const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
// As the person's main held it: the four design stages approved, Code
// Generation and the Unit's gate still awaiting approval.
const STALE_ALPHA = "| alpha | - | [x] | [x] | [x] | [x] | [?] | [?] |";
const DONE_ALPHA = "| alpha | - | [x] | [x] | [x] | [x] | [x] | [x] |";
const STALE_SKELETON = "| skeleton | - | [x] | [x] | [x] | [x] | [?] | [?] |";

// The lead's main with alpha's five approvals in the audit trail (beta waits
// on alpha) and alpha's Unit Progress row as `row`, committed on main, with no
// remote, so the claim's integration ref is the local main.
// `edit` changes the state and alpha's audit shard before the commit.
function mainWithAlphaRow(
  row: string,
  edit: { state?: (text: string) => string; audit?: (text: string) => string } = {},
): string {
  const { seed } = makeSeed();
  completeUnitOnMain(seed, "alpha");
  editShard(seed, "alpha", edit.audit);
  const statePath = seededStateFile(seed);
  const state = readFileSync(statePath, "utf-8");
  writeFileSync(statePath, (edit.state ?? ((text) => text))(state.replace(unitProgressRow(seed, "alpha"), row)));
  git(seed, ["remote", "remove", "origin"]);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "alpha built on main; approved, Build and Test held"]);
  expect(unitProgressRow(seed, "alpha")).toBe(row);
  return seed;
}

// The shard with one stage skipped for the Unit instead of built and
// approved: its UNIT_SKIPPED row stands where its receipt and gate were.
function skippedInstead(unit: string, stage: string): (text: string) => string {
  return (text) =>
    text.split(/(?<=\n---\n)/).flatMap((block) => {
      if (!block.includes(`**Stage**: ${stage}\n`)) return [block];
      if (!block.includes("**Event**: UNIT_COMPLETED")) return [];
      return [auditBlock("UNIT_SKIPPED", unit, 1, stage, "**Reason**: the person asked to skip it\n")];
    }).join("");
}

// The lead's main with the skeleton stance on and the skeleton's Unit Progress
// row as `row` (makeSeed records its five approvals), committed on main, with
// no remote: alpha waits on the skeleton.
function skeletonMainWithRow(row: string, audit?: (text: string) => string): string {
  const { seed } = makeSeed();
  editShard(seed, "skeleton", audit);
  const statePath = seededStateFile(seed);
  const state = readFileSync(statePath, "utf-8");
  writeFileSync(
    statePath,
    state
      .replace("- **State Version**: 8", "- **State Version**: 8\n- **Skeleton Stance**: on")
      .replace(unitProgressRow(seed, "skeleton"), row),
  );
  git(seed, ["remote", "remove", "origin"]);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "skeleton built on main; approved, Build and Test held"]);
  expect(unitProgressRow(seed, "skeleton")).toBe(row);
  return seed;
}

// The main-built Unit's audit shard (completeUnitOnMain) as `edit` leaves it.
function editShard(seed: string, unit: string, edit?: (text: string) => string): void {
  if (!edit) return;
  const shard = join(seededAuditDir(seed), `main-built-${unit}.md`);
  writeFileSync(shard, edit(readFileSync(shard, "utf-8")));
}

// The shard without one stage's GATE_APPROVED: that stage is not approved.
function withoutApproval(stage: string): (text: string) => string {
  return (text) =>
    text.split(/(?<=\n---\n)/).filter((block) =>
      !(block.includes("**Event**: GATE_APPROVED") && block.includes(`**Stage**: ${stage}\n`))
    ).join("");
}

// The shard as a Unit walked unit-end records it: no per-stage approvals, one
// approval at its last stage scoped unit-end, which covers the Unit's stages.
function unitEndApprovalOnly(approved: boolean): (text: string) => string {
  return (text) =>
    text.split(/(?<=\n---\n)/).flatMap((block) => {
      if (!block.includes("**Event**: GATE_APPROVED")) return [block];
      if (!approved || !block.includes("**Stage**: code-generation\n")) return [];
      return [block.replace("**Gate Scope**: per-stage", "**Gate Scope**: unit-end")];
    }).join("");
}

const UNIT_END = (state: string): string =>
  state.replace("- **Unit Gate Rhythm**: per-stage", "- **Unit Gate Rhythm**: unit-end");
// A Unit walked unit-end: every stage settled, its one gate awaiting approval.
const UNIT_END_ALPHA = "| alpha | - | [x] | [x] | [x] | [x] | [x] | [?] |";

function claimFromWorktree(main: string, unit: string): { status: number | null; out: string } {
  const made = runMergeTool(WORKTREE, ["create", "--slug", unit, "--base", "main"], main);
  expect(made.status, made.out).toBe(0);
  const checkout = JSON.parse(made.stdout).worktree_path as string;
  return runMergeTool(UNIT, ["claim", unit, "--team", "session2"], checkout);
}

describe("t-team-claim-stale-unit-progress: a claim reads a dependency approved in the record as done", () => {
  // The record's own answer: the engine's projection of the audit trail, the
  // one the status screen shows, has alpha done in every column.
  test("the Unit Progress derived from the record has alpha done", () => {
    const main = mainWithAlphaRow(STALE_ALPHA);
    const state = readFileSync(seededStateFile(main), "utf-8");
    const derived = deriveTeamUnitProgressModel(main, state, readAuditShardEvents(main), undefined, { readOnly: true });
    expect(derived.section).toContain(DONE_ALPHA);
  });

  // The control: main's committed table as the record has it. The claim holds,
  // so only the table's lag stands in the way of the case below.
  test("with alpha's row committed as the record has it, a worktree claims beta", () => {
    const claim = claimFromWorktree(mainWithAlphaRow(DONE_ALPHA), "beta");
    expect(claim.status, claim.out).toBe(0);
  });

  // The defect. Fails today with {"error":"beta waits on alpha"}; passes once
  // the claim judges the dependency the way the record does.
  test("with alpha approved in the record but its committed row awaiting approval, a worktree claims beta", () => {
    const claim = claimFromWorktree(mainWithAlphaRow(STALE_ALPHA), "beta");
    expect(claim.out).not.toContain("beta waits on alpha");
    expect(claim.status, claim.out).toBe(0);
  });

  // The walking skeleton the same way. Fails today; passes with the same fix.
  test("with the skeleton approved in the record but its committed row awaiting approval, a worktree claims alpha", () => {
    const claim = claimFromWorktree(skeletonMainWithRow(STALE_SKELETON), "alpha");
    expect(claim.out).not.toContain("walking skeleton");
    expect(claim.status, claim.out).toBe(0);
  });

  // A Unit walked unit-end, its one gate approved in the record and its
  // committed gate cell awaiting approval: the claim passes.
  test("with alpha walked unit-end and its end gate approved in the record, a worktree claims beta", () => {
    const main = mainWithAlphaRow(UNIT_END_ALPHA, { state: UNIT_END, audit: unitEndApprovalOnly(true) });
    const claim = claimFromWorktree(main, "beta");
    expect(claim.status, claim.out).toBe(0);
  });

  // The record has no approval of alpha's Code Generation: alpha is not done,
  // so beta still waits, and the refusal names what alpha needs on main and the
  // step that lets beta's claim pass.
  test("with alpha's Code Generation not approved in the record, beta's claim is refused with what alpha needs", () => {
    const claim = claimFromWorktree(mainWithAlphaRow(STALE_ALPHA, { audit: withoutApproval("code-generation") }), "beta");
    expect(claim.status, claim.out).not.toBe(0);
    expect(JSON.parse(claim.out).error).toBe(
      "beta waits on alpha: Code Generation is not approved for alpha on main; claim beta again once alpha's approvals are committed on main",
    );
  });

  // Walked unit-end with its end gate not approved: every stage is settled, so
  // the refusal names the gate.
  test("with alpha walked unit-end and its end gate not approved, beta's claim is refused naming the gate", () => {
    const main = mainWithAlphaRow(UNIT_END_ALPHA, { state: UNIT_END, audit: unitEndApprovalOnly(false) });
    const claim = claimFromWorktree(main, "beta");
    expect(claim.status, claim.out).not.toBe(0);
    expect(JSON.parse(claim.out).error).toBe(
      "beta waits on alpha: alpha's gate is not approved on main; claim beta again once alpha's approvals are committed on main",
    );
  });

  // The skeleton the same way: not approved in the record, every Unit waits,
  // and the refusal says what the skeleton needs, once.
  test("with the skeleton's Code Generation not approved in the record, alpha's claim is refused with what the skeleton needs", () => {
    const claim = claimFromWorktree(skeletonMainWithRow(STALE_SKELETON, withoutApproval("code-generation")), "alpha");
    expect(claim.status, claim.out).not.toBe(0);
    expect(JSON.parse(claim.out).error).toBe(
      'the walking skeleton, Unit "skeleton", is not complete on main yet: Code Generation is not approved for ' +
        "skeleton on main; claim alpha again once skeleton's approvals are committed on main",
    );
  });

  // A stage the Unit skipped owes no approval: with its committed cell not
  // done and no gate for it in the record, the derivation has alpha done, and
  // so does the claim.
  test("with a stage alpha skipped and its committed row behind, a worktree claims beta", () => {
    const main = mainWithAlphaRow("| alpha | - | [x] | [ ] | [x] | [x] | [?] | [?] |", {
      audit: skippedInstead("alpha", "nfr-requirements"),
    });
    const state = readFileSync(seededStateFile(main), "utf-8");
    const derived = deriveTeamUnitProgressModel(main, state, readAuditShardEvents(main), undefined, { readOnly: true });
    expect(derived.section).toContain(DONE_ALPHA);
    const claim = claimFromWorktree(main, "beta");
    expect(claim.status, claim.out).toBe(0);
  });

  // The landing reads the same: a team that claimed beta while main's row for
  // alpha was behind pins it at main, rather than being told beta waits on alpha.
  test("with alpha's committed row behind on the shared main, beta's candidate pins there", () => {
    const { seed, remote } = makeSeed();
    completeUnitOnMain(seed, "alpha");
    const statePath = seededStateFile(seed);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(unitProgressRow(seed, "alpha"), STALE_ALPHA));
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-m", "alpha built on main; approved, Build and Test held"]);
    git(seed, ["push", "origin", "main"]);
    prepareCandidate(remote, "beta", "beta-team");
    const pin = runMergeTool(UNIT, ["pin", "beta"], seed);
    expect(pin.out).not.toContain("which has not landed on main yet");
    expect(pin.status, pin.out).toBe(0);
  });
});
