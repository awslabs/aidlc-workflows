// covers: subcommand:aidlc-swarm:prepare, function:swarmSourceUnchangedInStage
//
// t-swarm-prepare-list-missing in a workspace of several repositories. On a
// teammate's machine each repository's own last landing is read from its commit,
// so a change they committed in one is still asked about, named with its
// repository. The workspace root holds the records and no commit names it, and a
// repository with no landing yet has none: there nothing can tell what moved, and
// the next batch builds as one checkout does, its plan not asked about again.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { workspaceSourceState } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { swarmSourceUnchangedInStage } from "../../dist/claude/.claude/tools/aidlc-swarm-source.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { CHECK, cleanupCheckpointFixtures, fixture, git, STAGE } from "../harness/swarm-checkpoint.ts";
import {
  elsewhere, landedBatch, ok, personCommits, prepareLater, REFUSED, refusal, UNITS,
} from "../harness/swarm-landing-list.ts";
import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
const outside: string[] = [];
afterEach(() => {
  cleanupCheckpointFixtures();
  while (outside.length) rmSync(outside.pop()!, { recursive: true, force: true });
}, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const MOVED_HERE = "Source files changed since this plan was approved. Building later now.";
const REPO = "repo-a";

// The Units' code is in repo-a, beside the workspace root that holds the records;
// batch 1 landed there and the later plan was approved after it.
function landedInRepo(): string {
  return landedBatch("strict", "after", () => fixture(UNITS, CHECK, false, REPO));
}

// The teammate's machine, with a .env repo-a ignores there.
function teammateWithEnv(pd: string): void {
  elsewhere(pd, false);
  const repo = join(pd, REPO);
  appendFileSync(resolve(repo, git(repo, ["rev-parse", "--git-path", "info/exclude"])), ".env\n");
  writeFileSync(join(repo, ".env"), "LOCAL_PORT=3000\n");
}

function since(pd: string) {
  return swarmSourceUnchangedInStage(pd, STAGE, workspaceSourceState(pd)!);
}

describe("a teammate's machine in a workspace of several repositories", () => {
  test("nothing can tell for the workspace root: the next batch builds as one checkout does", () => {
    const pd = landedInRepo();
    teammateWithEnv(pd);
    const told = since(pd);
    expect(ok(prepareLater(pd, ["--repo", REPO])).notices).toEqual([MOVED_HERE]);
    expect(told).toEqual({ state: "cannot-tell" });
  });

  test("a loose file at the workspace root that no repository holds: the same", () => {
    const pd = landedInRepo();
    teammateWithEnv(pd);
    writeFileSync(join(pd, "NOTES.md"), "# notes\n");
    const told = since(pd);
    expect(ok(prepareLater(pd, ["--repo", REPO])).notices).toEqual([MOVED_HERE]);
    expect(told).toEqual({ state: "cannot-tell" });
  });

  // payments, made elsewhere and cloned beside repo-a, joins the work after
  // batch 1 landed: no landing of it to read.
  test("a repository with no landing yet: the same", () => {
    const pd = landedInRepo();
    const seed = mkdtempSync(join(tmpdir(), "t-prepare-payments-"));
    outside.push(seed);
    mkdirSync(join(seed, "src"), { recursive: true });
    writeFileSync(join(seed, "src", "api.ts"), "export const api = 1;\n");
    git(seed, ["init", "-q", "-b", "main"]);
    git(seed, ["add", "-A"]);
    git(seed, [...ID, "commit", "-qm", "seed"]);
    git(pd, ["clone", "-q", seed, "payments"]);
    const added = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"),
      "intent", "add-repo", "payments", "--project-dir", pd,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, encoding: "utf-8" });
    expect(added.status, `${added.stdout}${added.stderr}`).toBe(0);
    teammateWithEnv(pd);
    const told = since(pd);
    expect(ok(prepareLater(pd, ["--repo", REPO])).notices).toEqual([MOVED_HERE]);
    expect(told).toEqual({ state: "cannot-tell" });
  });

  test("a change they committed in the repository that landed is still asked about, named", () => {
    const pd = landedInRepo();
    teammateWithEnv(pd);
    personCommits(join(pd, REPO));
    const refused = prepareLater(pd, ["--repo", REPO]);
    expect(refused.code).toBe(1);
    expect(refusal(refused)).toBe(REFUSED);
    expect(since(pd)).toEqual({ state: "changed", files: [`${REPO}/src/other.ts`] });
  });
});

test("on the first machine, the same change is asked about, named", () => {
  const pd = landedInRepo();
  personCommits(join(pd, REPO));
  const refused = prepareLater(pd, ["--repo", REPO]);
  expect(refused.code).toBe(1);
  expect(refusal(refused)).toBe(REFUSED);
  expect(since(pd)).toEqual({ state: "changed", files: [`${REPO}/src/other.ts`] });
});
