// covers: function:delegatedWorktreeIntent, subcommand:aidlc-swarm:prepare, subcommand:aidlc-swarm:finalize
//
// Two pieces of work recorded in one checkout (#1274). A swarm Unit's worktree
// has no active-intent cursor of its own (the cursor is gitignored) and no
// session binding, and the project's records are committed, so both pieces of
// work are in the worktree. The worktree works on the piece it was made for,
// whatever the main checkout's cursor says while the Unit is built: on the
// other piece (a second chat switched to it) or on none. The Unit is checked,
// reviewed in its worktree and finalized.
// Inputs: the project's own repository and a recorded repository in a
// workspace (records only in the roof); one piece of work and two; the main
// checkout's cursor kept, moved to the other piece, and removed; a cursor of
// the worktree's own, and worktree metadata that cannot be read.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkflowSelection } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { evaluateCodeGenerationApproval, codeGenerationExecutionAllowed, codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { DEFAULT_RECORD_DIR, seededStateFile } from "../harness/fixtures.ts";
import {
  CHECK, cleanupCheckpointFixtures, fixture, git, prepare, reviewRevisedSource, swarm, wt, writeUnitSource,
} from "../harness/swarm-checkpoint.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures);

const OTHER_UUID = "00000000-0000-7000-8000-000000000002";
const OTHER_DIR = `other-${OTHER_UUID.replace(/-/g, "").slice(-16)}`;

const intentsDir = (pd: string) => join(pd, "aidlc", "spaces", "default", "intents");
const cursor = (pd: string) => join(intentsDir(pd), "active-intent");

// A second piece of work beside the fixture's, at its own Code Generation for
// the same Unit name; the project's cursor stays on the fixture's work.
function addOtherIntent(pd: string, repo: string | null): void {
  const record = join(intentsDir(pd), OTHER_DIR);
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "aidlc-state.md"), readFileSync(seededStateFile(pd), "utf-8")
    .replace("- **Project**: Swarm resume", "- **Project**: Other work"));
  const registry = join(intentsDir(pd), "intents.json");
  const entries = JSON.parse(readFileSync(registry, "utf-8"));
  entries.push({ uuid: OTHER_UUID, slug: "other", dirName: OTHER_DIR, status: "in-flight",
    ...(repo === null ? {} : { repos: [repo] }) });
  writeFileSync(registry, JSON.stringify(entries));
  expect(readFileSync(cursor(pd), "utf-8").trim()).toBe(DEFAULT_RECORD_DIR);
  if (repo === null) {
    git(pd, ["add", "-A"]);
    git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", "other work"]);
  }
}

type Cursor = "kept" | "moved" | "removed";

// `whileReviewed` is what the main checkout's cursor does while the Unit is
// reviewed in its worktree; it is back on the Unit's work for finalize.
function buildAndFinalize(pd: string, repo: string | null, other: boolean, whileReviewed: Cursor = "kept"): void {
  const prepared = prepare(pd);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  const child = wt(pd);
  expect(existsSync(join(child, ".aidlc", "worktree-meta.json"))).toBe(true);
  expect(existsSync(cursor(child))).toBe(false);
  expect(existsSync(join(intentsDir(child), OTHER_DIR))).toBe(other && repo === null);
  writeUnitSource(pd, "alpha", 2);
  // The worker writes the stage's documents in its worktree, as the swarm protocol has it.
  if (repo !== null) {
    cpSync(codeGenerationRecordDir(pd, "alpha"), codeGenerationRecordDir(child, "alpha"), { recursive: true, force: false });
  }
  const checked = swarm(pd, ["check", "alpha"]);
  expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
  if (whileReviewed === "moved") writeFileSync(cursor(pd), `${OTHER_DIR}\n`);
  if (whileReviewed === "removed") rmSync(cursor(pd));
  expect(resolveWorkflowSelection(child).intent).toBe(DEFAULT_RECORD_DIR);
  // The worker in the worktree may still write the Unit's code.
  expect(codeGenerationExecutionAllowed(child, { unit: "alpha" }), JSON.stringify(evaluateCodeGenerationApproval(child, { unit: "alpha" }))).toBe(true);
  reviewRevisedSource(pd, "alpha", ["src/alpha.ts"], child);
  writeFileSync(cursor(pd), `${DEFAULT_RECORD_DIR}\n`);
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
  const row = (JSON.parse(finalized.out) as { units: Array<{ unit: string; landing_branch?: string }> })
    .units.find((unit) => unit.unit === "alpha");
  expect(row?.landing_branch, finalized.out).toBe("main");
}

describe("a swarm Unit's worktree with two pieces of work in one checkout", () => {
  for (const repo of [null, "repo-a"]) {
    const where = repo === null ? "the project's own repository" : "a recorded repository";
    test(`in ${where}: one piece of work, the Unit finalizes`, () => {
      buildAndFinalize(fixture(["alpha"], CHECK, false, repo), repo, false);
    });

    for (const whileReviewed of ["kept", "moved", "removed"] as const) {
      test(`in ${where}: two pieces of work, cursor ${whileReviewed} during the review, the worktree keeps its own and the Unit finalizes`, () => {
        const pd = fixture(["alpha"], CHECK, false, repo);
        addOtherIntent(pd, repo);
        buildAndFinalize(pd, repo, true, whileReviewed);
      });
    }
  }

  // Only the main checkout's cursor gives way: a cursor the worktree has of its
  // own still names its work, and worktree metadata that cannot be read leaves
  // the main checkout's cursor in charge.
  test("in the project's own repository: the worktree's own cursor and unreadable metadata resolve as before", () => {
    const pd = fixture(["alpha"], CHECK, false, null);
    addOtherIntent(pd, null);
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    const child = wt(pd);
    writeFileSync(cursor(child), `${OTHER_DIR}\n`);
    expect(resolveWorkflowSelection(child).intent).toBe(OTHER_DIR);
    rmSync(cursor(child));
    const meta = join(child, ".aidlc", "worktree-meta.json");
    const written = readFileSync(meta, "utf-8");
    writeFileSync(meta, "{");
    expect(resolveWorkflowSelection(child).intent).toBe(DEFAULT_RECORD_DIR);
    writeFileSync(meta, written);
    expect(resolveWorkflowSelection(child).intent).toBe(DEFAULT_RECORD_DIR);
  });
});
