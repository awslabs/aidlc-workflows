// covers: function:claimOfLocalRecord, subcommand:aidlc-unit:claim, subcommand:aidlc-unit:publish, subcommand:aidlc-unit:pin, subcommand:aidlc-worktree:create, subcommand:aidlc-utility:doctor
//
// A Unit built in a worktree `aidlc engine worktree create` made, and claimed
// there (the guide's "Sibling worktrees" flow), has its receipts written by
// the engine itself into the claim's tracked shard, as a clone does, so
// publish ships them and pin takes the candidate (#4618). The engine writes
// every receipt here (appendAuditEntry), never straight into the shard. A
// Bolt worktree audit-fork forked from a claimed checkout still keeps its rows
// in its local record alone, for audit-merge to carry back once. Doctor counts
// a claimed worktree as in use and never offers to discard it.
//
// Mechanism: cli - spawns the shipped tools against a seeded team project, and
// writes the Unit's receipts through the engine's audit writer in-process
// (prepareCandidate's throughEngine) and the real write hook.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { worktreePath } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC, fixtureIntentId8, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import { UNIT, approveMerge, cleanupTempDirs, clone, git, makeSeed, prepareCandidate, runMergeTool } from "../harness/team-unit-merge.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTempDirs);

const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const AUDIT = join(AIDLC_SRC, "tools", "aidlc-audit.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");

const PIN_TAKES = ["UNIT_COMPLETED", "PLAN_APPROVAL_RECORDED", "REVIEW_REQUESTED", "REVIEW_COMPLETED", "GATE_APPROVED"];

function events(text: string): string[] {
  return [...text.matchAll(/^\*\*Event\*\*: (\S+)/gm)].map((match) => match[1]);
}

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

// Alpha's worktree made from main, as the guide's sibling-worktree flow makes it.
function engineWorktree(main: string): string {
  const made = runMergeTool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], main);
  expect(made.status, made.out).toBe(0);
  return JSON.parse(made.stdout).worktree_path as string;
}

function doctor(projectDir: string): string {
  const result = spawnSync(process.execPath, [UTILITY, "doctor", "--verbose", "--project-dir", projectDir], {
    cwd: projectDir,
    env: process.env,
    encoding: "utf-8",
  });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

describe("t-team-claim-engine-worktree-receipts: a Unit claimed in an engine worktree pins", () => {
  for (const withRemote of [false, true]) {
    test(`claimed in the worktree${withRemote ? "" : " with no remote"}: the receipts reach the claim's shard and pin takes the candidate`, () => {
      const { seed: main, remote } = makeSeed();
      if (!withRemote) git(main, ["remote", "remove", "origin"]);
      const checkout = engineWorktree(main);
      const { auditShard, candidateOid } = prepareCandidate(withRemote ? remote : "", "alpha", "engine-wt", {
        checkout,
        throughEngine: true,
      });
      const tracked = readOrEmpty(join(seededRecordDir(checkout), "audit", auditShard));
      for (const event of PIN_TAKES) expect(events(tracked)).toContain(event);
      // Each receipt once: the shard holds one copy, the local record all rows.
      expect(events(tracked).filter((event) => event === "UNIT_COMPLETED")).toHaveLength(5);
      const local = readFileSync(join(seededRecordDir(checkout), ".aidlc-engine", "audit", auditShard), "utf-8");
      expect(events(local).filter((event) => event === "UNIT_COMPLETED")).toHaveLength(5);
      expect(candidateOid).not.toBe("");
      const pin = runMergeTool(UNIT, ["pin", "alpha"], main);
      expect(pin.status, pin.out).toBe(0);
    });
  }

  test("a fresh clone, receipts through the engine: pin takes the candidate, as before", () => {
    const { seed, remote } = makeSeed();
    const checkout = clone(remote, "engine-clone");
    prepareCandidate(remote, "alpha", "engine-clone", { checkout, throughEngine: true });
    const pin = runMergeTool(UNIT, ["pin", "alpha"], seed);
    expect(pin.status, pin.out).toBe(0);
  });

  test("a Bolt worktree forked from a claimed checkout keeps its rows in its local record for audit-merge", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "engine-fork");
    const claim = runMergeTool(UNIT, ["claim", "alpha", "--team", "engine-fork"], checkout);
    expect(claim.status, claim.out).toBe(0);
    expect(runMergeTool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout).status).toBe(0);
    expect(runMergeTool(STATE, ["fork", "--slug", "alpha"], checkout).status).toBe(0);
    const fork = runMergeTool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(fork.status, fork.out).toBe(0);
    const wt = worktreePath(checkout, fixtureIntentId8(checkout), "alpha");
    const wtLocal = JSON.parse(fork.stdout).worktree_audit as string;
    expect(basename(dirname(dirname(wtLocal)))).toBe(".aidlc-engine");
    // The Unit's receipt for an artifact the worker wrote in the Bolt worktree,
    // as the write hook records it there: a row pin takes.
    const artifact = join(seededRecordDir(wt), "construction", "alpha", "functional-design", "business-logic-model.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(artifact, "# Business Logic Model\n\nforked worktree receipt\n");
    const hooked = spawnSync(process.execPath, [join(AIDLC_SRC, "hooks", "aidlc-write-audit-log.ts")], {
      cwd: wt,
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: artifact } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: wt },
      encoding: "utf-8",
    });
    expect(hooked.status, `${hooked.stdout}${hooked.stderr}`).toBe(0);
    expect(events(readFileSync(wtLocal, "utf-8"))).toContain("ARTIFACT_CREATED");
    const wtTracked = join(dirname(dirname(dirname(wtLocal))), "audit", basename(wtLocal));
    expect(events(readOrEmpty(wtTracked))).not.toContain("ARTIFACT_CREATED");
    const merged = runMergeTool(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(merged.status, merged.out).toBe(0);
    const claimShard = JSON.parse(claim.stdout).audit_shard as string;
    const mainTracked = readFileSync(join(seededRecordDir(checkout), "audit", claimShard), "utf-8");
    expect(events(mainTracked).filter((event) => event === "ARTIFACT_CREATED")).toHaveLength(1);
  });

  test("doctor counts a claimed engine worktree as in use and offers no discard for it", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    const checkout = engineWorktree(main);
    const claim = runMergeTool(UNIT, ["claim", "alpha", "--team", "Team A"], checkout);
    expect(claim.status, claim.out).toBe(0);
    const report = doctor(main);
    const name = basename(checkout);
    expect(report).toContain(`Orphan worktrees: 0 (1 holding a Unit claim: ${name})`);
    expect(report).not.toMatch(/fail\s+Orphan worktrees/);
    expect(report).not.toMatch(/fail\s+Orphan state files/);
  });

  test("doctor counts a claimed engine worktree as in use whatever slug it was made with", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    const made = runMergeTool(WORKTREE, ["create", "--slug", "alpha-wt", "--base", "main"], main);
    expect(made.status, made.out).toBe(0);
    const checkout = JSON.parse(made.stdout).worktree_path as string;
    const claim = runMergeTool(UNIT, ["claim", "alpha", "--team", "Team A"], checkout);
    expect(claim.status, claim.out).toBe(0);
    expect(doctor(main)).toContain(`Orphan worktrees: 0 (1 holding a Unit claim: ${basename(checkout)})`);
  });

  test("doctor still reports a Bolt forked from a claimed checkout once its Bolt Refs are gone", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "orphan-fork");
    expect(runMergeTool(UNIT, ["claim", "alpha", "--team", "orphan-fork"], checkout).status).toBe(0);
    expect(runMergeTool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout).status).toBe(0);
    expect(runMergeTool(STATE, ["fork", "--slug", "alpha"], checkout).status).toBe(0);
    const fork = runMergeTool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(fork.status, fork.out).toBe(0);
    // What a failed swarm prepare leaves: the Bolt out of Bolt Refs, no merge or discard row.
    const state = seededStateFile(checkout);
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \*\*Bolt Refs\*\*:.*$/m, "- **Bolt Refs**:"));
    const report = doctor(checkout);
    expect(report).toMatch(/fail\s+Orphan worktrees: 1 drift/);
    expect(report).not.toContain("holding a Unit claim");
  });

  test("doctor still reports an engine worktree that holds no claim", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    engineWorktree(main);
    expect(doctor(main)).toMatch(/fail\s+Orphan worktrees: 1 drift/);
  });

  // The claim is over, though the worktree's own copy still reads as held: it
  // learns of the landing from a pull, and of a release from nobody.
  test("doctor reports a claimed worktree as left behind once its Unit has landed, before the worktree pulled it", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    const checkout = engineWorktree(main);
    prepareCandidate("", "alpha", "engine-wt", { checkout, throughEngine: true });
    expect(doctor(main)).toContain("1 holding a Unit claim");
    approveMerge(main, "alpha");
    expect(doctor(main)).toContain("1 holding a Unit claim");
    const land = runMergeTool(UNIT, ["land", "alpha", "--target", "main"], main);
    expect(land.status, land.out).toBe(0);
    const report = doctor(main);
    expect(report).toMatch(/fail\s+Orphan worktrees: 1 drift/);
    expect(report).not.toContain("holding a Unit claim");
  });

  test("doctor reports a claimed worktree as left behind once the lead released the claim", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    const checkout = engineWorktree(main);
    expect(runMergeTool(UNIT, ["claim", "alpha", "--team", "Team A"], checkout).status).toBe(0);
    const released = runMergeTool(UNIT, ["release", "alpha"], main);
    expect(released.status, released.out).toBe(0);
    const report = doctor(main);
    expect(report).toMatch(/fail\s+Orphan worktrees: 1 drift/);
    expect(report).not.toContain("holding a Unit claim");
  });

  test("doctor, with a remote: a Unit claimed again in another worktree leaves the first behind and the second in use", () => {
    const { seed: main } = makeSeed();
    const first = engineWorktree(main);
    expect(runMergeTool(UNIT, ["claim", "alpha", "--team", "Team A"], first).status).toBe(0);
    expect(doctor(main)).toContain(`Orphan worktrees: 0 (1 holding a Unit claim: ${basename(first)})`);
    expect(runMergeTool(UNIT, ["release", "alpha"], main).status).toBe(0);
    const made = runMergeTool(WORKTREE, ["create", "--slug", "alpha-again", "--base", "main"], main);
    expect(made.status, made.out).toBe(0);
    const again = runMergeTool(UNIT, ["claim", "alpha", "--team", "Team B"], JSON.parse(made.stdout).worktree_path as string);
    expect(again.status, again.out).toBe(0);
    expect(doctor(main)).toMatch(new RegExp(`fail\\s+Orphan worktrees: 1 drift - ${basename(first)}$`, "m"));
  });

  test("doctor counts a claimed worktree whose own log cannot be read as in use, and offers no discard for it", () => {
    const { seed: main } = makeSeed();
    git(main, ["remote", "remove", "origin"]);
    const checkout = engineWorktree(main);
    const claim = runMergeTool(UNIT, ["claim", "alpha", "--team", "Team A"], checkout);
    expect(claim.status, claim.out).toBe(0);
    // A folder where the log belongs: it is there and no reader can read it.
    const log = join(seededRecordDir(checkout), ".aidlc-engine", "audit", JSON.parse(claim.stdout).audit_shard as string);
    rmSync(log, { force: true });
    mkdirSync(log, { recursive: true });
    const report = doctor(main);
    expect(report).toContain(`Orphan worktrees: 0 (1 holding a Unit claim: ${basename(checkout)})`);
    expect(report).not.toMatch(/fail\s+Orphan state files/);
  });
});
