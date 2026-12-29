// covers: subcommand:aidlc-unit:merged, function:checkTeamResults, function:resultAtTip, function:unitMergeVerdict
//
// A commit made after the lead's sign-off and merged before the lead looks: the Unit is not done until it is signed off
// again, whichever way it was merged, with its branch gone, on the builder's fork, or with git's own copy of the branch
// in the lead's clone older than what was merged.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import {
  asked, branchCopy, branchDeleted, branchGone, byHand, FIX, type Home, isDone, MERGED, merges, NEW_FILE, noticesOf, rewrites, shown, signedOff,
  signs, signsHandCommit, updateBranchOnHost, wordOf,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, commitOnHost, git, mergeOnHost, next, run, squashOnHost, tempDir, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

// The lead's next step asks once more, and the Unit is done only after that yes.
function askedThenDone(home: Home): void {
  const step = next(home.dir);
  expect(wordOf(home).done, shown(step)).toBeUndefined();
  expect(asked(step), shown(step)).toEqual(["unit-signoff", MERGED]);
  signs(home);
  isDone(home);
}

// A merge git cannot prove: the board names the commit, and the lead's word counts it.
function countedByWord(home: Home): void {
  const step = next(home.dir);
  expect(noticesOf(step), shown(step)).toContain(
    `The repo has ${git(home.remote, ["rev-parse", "--short=7", "main"])} "refunds (squashed)" changing every file of refunds; if that is refunds merged, say so.`,
  );
  const said = run(UNIT, ["merged", "refunds", "--repo", ".", "--person-words", "yes, that is it"], home.dir);
  expect(said.status, said.out).toBe(0);
}

describe("a commit made after the sign-off and merged before the lead looks", () => {
  for (const how of ["merge", "squash", "rebase", "fast-forward"] as const) {
    test(`(${how}): the Unit is not done until it is signed off again`, () => {
      const { home, alice } = signedOff();
      byHand(alice, FIX);
      merges(home, how);
      askedThenDone(home);
    });
  }

  for (const how of ["rebase", "fast-forward"] as const) {
    test(`that adds a file alone (${how}), the branch still there, is asked about`, () => {
      const { home, alice } = signedOff();
      byHand(alice, NEW_FILE);
      merges(home, how);
      askedThenDone(home);
    });
  }

  test("that adds a file alone, squashed with its branch deleted, is asked about", () => {
    const { home, alice } = signedOff();
    byHand(alice, NEW_FILE);
    squashOnHost(home.remote, "refunds", "refunds, squashed");
    askedThenDone(home);
  });

  // GitLab's squash goes in under a merge commit; the plain merge commit has the branch as its second parent.
  for (const [how, merge] of [
    ["a merge commit", (host: string) => mergeOnHost(host, "refunds", "merge")],
    ["a squash under a merge commit", (host: string) => squashOnHost(host, "refunds", "refunds", "Merge branch 'refunds' into 'main'")],
  ] as const) {
    test(`by ${how}, the branch and git's copy of it gone, is asked about`, () => {
      const { home, alice } = signedOff();
      byHand(alice, NEW_FILE);
      merge(home.remote);
      branchGone(home);
      askedThenDone(home);
    });
  }

  // main's own line then runs through the Unit's branch, where the merge of main is the only merge commit.
  test("by a fast-forward after main was merged into the branch, is asked about", () => {
    const { home } = signedOff();
    updateBranchOnHost(home.remote);
    commitOnHost(home.remote, "refunds", FIX, "review fix");
    merges(home, "fast-forward");
    askedThenDone(home);
  });

  // The builder's fork holds the branch, so the lead's repository first has the commit in the merge.
  test("from the builder's fork by a merge commit, is asked about", () => {
    const { home, alice } = signedOff();
    branchGone(home);
    byHand(alice, FIX, "refs/pull/41/head");
    const dir = join(tempDir("maintainer"), "repo");
    git(tempDir("maintainer-parent"), ["clone", "-q", home.remote, dir]);
    git(dir, ["config", "user.name", "maintainer"]);
    git(dir, ["config", "user.email", "maintainer@example.test"]);
    git(dir, ["fetch", "-q", "origin", "refs/pull/41/head"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge pull request #41 from alice/refunds", "FETCH_HEAD"]);
    git(dir, ["push", "-q", "origin", "HEAD:main"]);
    askedThenDone(home);
  });
});

// The lead's clone keeps the branch as it last fetched it: here at the commit they signed off, one behind the merge.
describe("a second commit by hand after the sign-off, merged with the branch deleted, git's copy of it older than the merge", () => {
  for (const how of ["merge", "squash"] as const) {
    test(`(${how}): is asked about`, () => {
      const { home, alice } = signedOff({ signed: false });
      signsHandCommit(home, alice);
      const signedAt = git(alice, ["rev-parse", "HEAD"]);
      byHand(alice, NEW_FILE);
      merges(home, how);
      branchDeleted(home);
      expect(branchCopy(home)).toBe(signedAt);
      askedThenDone(home);
    });
  }

  test("(squash, of a file signed off before): the board names the commit, and the lead's word that it merged brings the question", () => {
    const { home, alice } = signedOff({ signed: false });
    signsHandCommit(home, alice);
    byHand(alice, { "src/refunds.ts": 'export const built = "refunds, fixed twice";\n' });
    merges(home, "squash");
    branchDeleted(home);
    countedByWord(home);
    askedThenDone(home);
  });
});

test("a branch made over after the sign-off and squashed: the lead's word that it merged brings the question", () => {
  const { home, alice } = signedOff();
  rewrites(home, alice, FIX);
  merges(home, "squash");
  countedByWord(home);
  askedThenDone(home);
});
