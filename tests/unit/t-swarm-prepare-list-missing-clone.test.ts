// covers: subcommand:aidlc-swarm:prepare, function:swarmSourceUnchangedInStage, function:gitCommitSourceListing
//
// t-swarm-prepare-list-missing, continued. A real clone of a project that commits
// its records carries on the next batch without the plan being asked about again,
// its files checked out with CRLF line endings too;
// a shallow clone, or one made after the branch was rewritten, does not hold the
// landing's commit, so nothing there can tell, and it builds as one checkout does.
// After a send-back, the list the last landing kept is not on a teammate's machine
// either: it builds the same way. Under relaxed and off nothing is asked, before or
// after, and the start says the same lines as under strict, a resume that carries
// on an edited plan included. A build in one checkout still names a file Git
// ignores that moved since the approval.

import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { workspaceSourceState } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { swarmSourceUnchangedInStage } from "../../dist/claude/.claude/tools/aidlc-swarm-source.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { seedBoltDagBatches } from "../harness/fixtures.ts";
import {
  answer, BUN, brief, cleanupChangeControlProjects, createProject, decide, GUARD, hookDrops, humanTurn, movedNotice,
  presentPlan, runChangeControlTool, startSession,
} from "../harness/change-control-plan-approval.ts";
import {
  cleanupCheckpointFixtures, fixtureWithShippedGitignore, git, prepare, projects, STAGE,
} from "../harness/swarm-checkpoint.ts";
import {
  converged, elsewhere, land, landedBatch, ok, prepareLater, sentBack, startRows, UNITS,
} from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterAll(cleanupChangeControlProjects, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const MOVED_HERE = "Source files changed since this plan was approved. Building later now.";

// A project that commits its records, as AI-DLC's own .gitignore part has it, with
// .env listed by the person; batch 1 landed, the later plan approved, and the
// records committed on the first machine.
function committedProject(approved: "before" | "after"): string {
  const pd = landedBatch("strict", approved, () =>
    fixtureWithShippedGitignore(UNITS, (code) => appendFileSync(join(code, ".gitignore"), "\n.env\n")));
  git(pd, ["add", "-A"]);
  git(pd, [...ID, "commit", "-qm", "the records"]);
  return pd;
}

// The teammate's own clone of it, over Git's transport, with their identity and
// their ignored .env. The fixture's Unit DAG is only in the runtime graph, which
// AI-DLC builds again on every machine from the Units' records; it is seeded
// here as it was on the first machine.
function cloneOf(pd: string, extra: string[] = []): string {
  const clone = mkdtempSync(join(tmpdir(), "t-prepare-clone-"));
  projects.push(clone);
  git(tmpdir(), ["clone", "-q", ...extra, pathToFileURL(pd).href, clone]);
  seedBoltDagBatches(clone, [UNITS, ["later"]]);
  git(clone, ["config", "user.name", "A Teammate"]);
  git(clone, ["config", "user.email", "teammate@example.com"]);
  writeFileSync(join(clone, ".env"), "LOCAL_PORT=3000\n");
  return clone;
}

function since(pd: string) {
  return swarmSourceUnchangedInStage(pd, STAGE, workspaceSourceState(pd)!);
}

describe("a teammate's real clone of a project that commits its records", () => {
  test("carries on the later batch without the plan asked about again", () => {
    const clone = cloneOf(committedProject("after"));
    const told = since(clone);
    expect(ok(prepareLater(clone)).notices).toEqual([]);
    expect(told).toMatchObject({ state: "unchanged" });
  });

  // Git writes the files with CRLF line endings there, as a Windows checkout does.
  test("a clone whose files are checked out with CRLF line endings carries on the same", () => {
    const clone = cloneOf(committedProject("after"), ["--config", "core.autocrlf=true"]);
    expect(readFileSync(join(clone, "src", "alpha.ts"), "utf-8")).toContain("\r\n");
    const told = since(clone);
    expect(ok(prepareLater(clone)).notices).toEqual([]);
    expect(told).toMatchObject({ state: "unchanged" });
  });

  test("a shallow clone does not hold the landing's commit: it builds as one checkout does", () => {
    const clone = cloneOf(committedProject("after"), ["--depth", "1"]);
    const told = since(clone);
    expect(ok(prepareLater(clone)).notices).toEqual([MOVED_HERE]);
    expect(told).toEqual({ state: "cannot-tell" });
  });

  test("a clone made after the branch was rewritten does not hold it either: the same", () => {
    const pd = committedProject("after");
    git(pd, ["reset", "-q", "--soft", git(pd, ["rev-list", "--max-parents=0", "HEAD"])]);
    git(pd, [...ID, "commit", "-qm", "one commit"]);
    const clone = cloneOf(pd);
    const told = since(clone);
    expect(ok(prepareLater(clone)).notices).toEqual([MOVED_HERE]);
    expect(told).toEqual({ state: "cannot-tell" });
  });
});

test("after a send-back, a teammate's machine without the list the last landing kept builds as one checkout does", () => {
  const pd = converged("strict");
  ok(land(pd, "alpha"));
  ok(land(pd, "beta"));
  sentBack(pd);
  elsewhere(pd);
  const told = since(pd);
  expect(JSON.parse(ok(prepare(pd, ["alpha"])).out).change_notices).toEqual([
    "Source files changed since this plan was approved. Building alpha now.",
  ]);
  expect(told).toEqual({ state: "cannot-tell" });
});

describe("relaxed and off ask nothing, and the start says what strict's says", () => {
  for (const policy of ["relaxed", "off"]) {
    test(`${policy}: approved before batch 1 landed, a teammate hears that files changed`, () => {
      const pd = landedBatch(policy, "before");
      elsewhere(pd);
      expect(ok(prepareLater(pd)).notices).toEqual([MOVED_HERE]);
    });

    test(`${policy}: approved after it landed, with only an ignored .env of theirs, nothing is said`, () => {
      const pd = landedBatch(policy, "after");
      elsewhere(pd);
      expect(ok(prepareLater(pd)).notices).toEqual([]);
      expect(startRows(pd)).toHaveLength(0);
    });
  }

  // The plan was edited after its approval, so the build carries the approved
  // plan on under the lowered fence (the start's other reader of what moved).
  test("relaxed: a teammate carrying on an edited plan hears the same about what moved", () => {
    for (const approved of ["before", "after"] as const) {
      const pd = landedBatch("relaxed", approved);
      elsewhere(pd);
      appendFileSync(join(codeGenerationRecordDir(pd, "later"), "code-generation-plan.md"), "\nKeep the API small.\n");
      const notices = ok(prepareLater(pd)).notices;
      expect(notices.includes(MOVED_HERE), `${approved}: ${JSON.stringify(notices)}`).toBe(approved === "before");
    }
  });
});

// One checkout: a file Git ignores can be the person's source there.
test("strict, one checkout: an ignored .env written after the approval is named as before", () => {
  const project = createProject("strict");
  writeFileSync(join(project, ".gitignore"), ".env\n");
  const questions = presentPlan(project);
  startSession(project, "one-checkout");
  expect(decide(project, questions, "one-checkout").code).toBe(0);
  humanTurn(project, "one-checkout");
  expect(answer(project, questions, "one-checkout").code).toBe(0);
  writeFileSync(join(project, ".env"), "LOCAL_PORT=3000\n");
  const printed = brief(project);
  expect(printed.code, printed.stderr).toBe(0);
  const handed = runChangeControlTool([BUN, GUARD], project, JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Task",
    tool_input: { subagent_type: "aidlc-developer-agent", prompt: printed.stdout },
    cwd: project,
  }));
  expect(handed.code, `${handed.stderr}\nDROPS:\n${hookDrops(project)}`).toBe(0);
  expect(handed.stdout).toContain(movedNotice("1 file", ".env"));
});
