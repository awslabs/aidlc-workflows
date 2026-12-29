// covers: function:codeWentIn, function:checkTeamResults
//
// The builder changes the Unit after the lead's sign-off and pushes it again through AI-DLC, and it is merged with its
// branch deleted before the lead looks. git's copy of the branch in the lead's clone is then still the one they signed
// off, older than the record: the record says what was pushed since, so the lead is asked once more.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import {
  AS_SIGNED, asked, askedThenDone, branchCopy, branchDeleted, branchGone, byHand, editedOnTheWayIn, type Files, FIX, type Home,
  isDone, merges, NEW_FILE, NOT_MERGED, pushesAgain, recordedHead, rewrites, saysMerged, shown, signedOff, signs,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, cloneOf, commitOnHost, git, next, run, takeIn, tempDir, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const inTheClone = (dir: string, commit: string): boolean => spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: dir }).status === 0;

describe("a push through AI-DLC after the sign-off, its branch deleted before the lead looks", () => {
  // The lead's clone has the branch as they signed it off, from their look right after the yes.
  function pushedSince(files: Files): { home: Home; alice: string; signedAt: string } {
    const { home, alice, record } = signedOff();
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    const signedAt = branchCopy(home);
    expect(signedAt).not.toBe("");
    pushesAgain(alice, record, files);
    return { home, alice, signedAt };
  }

  for (const [what, files, how] of [
    ["that changes a file they signed off", FIX, "fast-forward"],
    ["that changes a file they signed off", FIX, "rebase"],
    ["that adds a file and leaves the ones they signed off", NEW_FILE, "squash"],
  ] as const) {
    test(`${what}, merged (${how}): is asked about, and the Unit is done once it is signed off again`, () => {
      const { home, signedAt } = pushedSince(files);
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
      expect(branchCopy(home)).toBe(signedAt);
    });
  }

  // The record has the push, and nothing says that what came after it was taken in too.
  for (const how of ["fast-forward", "rebase"] as const) {
    test(`taken back by hand, merged (${how}): is asked about`, () => {
      const { home, alice, signedAt } = pushedSince(FIX);
      byHand(alice, { "src/refunds.ts": 'export const built = "refunds";\n' });
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
      expect(branchCopy(home)).toBe(signedAt);
    });
  }

  test("opens no Unit that waits on it for a teammate whose clone has the branch as it was signed off", () => {
    const { home, alice, record } = signedOff();
    const bea = cloneOf(home.remote, "bea");
    expect(git(bea, ["rev-parse", "refs/remotes/origin/refunds"])).toBe(git(home.remote, ["rev-parse", "refunds"]));
    pushesAgain(alice, record, FIX);
    merges(home, "fast-forward");
    branchDeleted(home);
    const take = takeIn("analytics", ["reporting", "--plan", fixtureIntentId8(home.dir), "--from", home.remote], bea);
    expect(take.status, take.out).not.toBe(0);
    expect(take.out).toContain("reporting waits on refunds");
  });

  // `read`: the lead has the push in their clone all the same, from reading the pull request.
  for (const read of [false, true]) {
    test(`whose merge git cannot prove${read ? ", the push itself in the lead's clone" : ""}: the lead's word that it merged brings the question`, () => {
      const files = { ...FIX, ...NEW_FILE };
      const { home, signedAt } = pushedSince(files);
      if (read) {
        git(home.remote, ["update-ref", "refs/pull/41/head", "refs/heads/refunds"]);
        git(home.dir, ["fetch", "-q", "origin", "refs/pull/41/head"]);
      }
      editedOnTheWayIn(home, files);
      branchDeleted(home);
      expect(inTheClone(home.dir, recordedHead(home))).toBe(read);
      saysMerged(home);
      expect(branchCopy(home)).toBe(signedAt);
      askedThenDone(home);
    });
  }

  // The lead signed the branch made over; their clone never had the push on record, so nothing shows which came first.
  test("made over by hand before the lead looked, whose merge git cannot prove: their word that it merged asks once more, and that yes holds", () => {
    const files = { ...FIX, ...NEW_FILE };
    const { home, alice, record } = signedOff();
    pushesAgain(alice, record, files);
    rewrites(home, alice, { "src/refunds.ts": 'export const built = "refunds, made over";\n' });
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
    signs(home);
    expect(next(home.dir).ask_type).toBeUndefined();
    editedOnTheWayIn(home, files);
    branchDeleted(home);
    expect(inTheClone(home.dir, recordedHead(home))).toBe(false);
    saysMerged(home);
    askedThenDone(home);
  });

  // What was signed off is on main again by a commit there, and beside it a file nobody signed.
  test("that changes a file they signed off and adds one, squashed, and a commit on main puts the first back: is asked about", () => {
    const { home, signedAt } = pushedSince({ ...FIX, ...NEW_FILE });
    merges(home, "squash");
    branchDeleted(home);
    commitOnHost(home.remote, "main", AS_SIGNED, "back to how it was");
    expect(git(home.remote, ["diff", "--name-only", signedAt, "main", "--", "src"])).toBe("src/totals.ts");
    askedThenDone(home);
  });

  // The merge took the push in, and what was put back since is on the branch alone.
  for (const how of ["fast-forward", "rebase"] as const) {
    test(`merged (${how}), and put back by hand on its branch after that: is asked about`, () => {
      const { home, alice } = pushedSince(FIX);
      merges(home, how);
      byHand(alice, AS_SIGNED);
      askedThenDone(home);
    });
  }

  for (const how of ["merge", "squash", "rebase", "fast-forward"] as const) {
    test(`taken back by hand, and the lead looks before it is merged (${how}): nothing is asked, and the Unit is done`, () => {
      const { home, alice } = pushedSince(FIX);
      byHand(alice, AS_SIGNED);
      const step = next(home.dir);
      expect(step.ask_type, shown(step)).toBeUndefined();
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });
  }
});

describe("a file of the Unit taken out by hand, and signed off so", () => {
  for (const [what, files, also, how] of [
    ["", NEW_FILE, {}, "merge"],
    ["", NEW_FILE, {}, "squash"],
    ["", NEW_FILE, {}, "rebase"],
    ["", NEW_FILE, {}, "fast-forward"],
    [", the file pushed in one commit with another", { ...FIX, ...NEW_FILE }, {}, "rebase"],
    [", a line changed in the same commit", NEW_FILE, FIX, "rebase"],
  ] as const) {
    test(`merged (${how})${what}: not asked again, and done`, () => {
      const { home, alice, record } = signedOff({ signed: false });
      pushesAgain(alice, record, files);
      git(alice, ["rm", "-q", "src/totals.ts"]);
      byHand(alice, also);
      const step = next(home.dir);
      expect(asked(step), shown(step)).toEqual(["unit-signoff", "refunds came back from alice: the repo not merged yet. Sign it off?"]);
      signs(home);
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });
  }
});

// The branch is on the builder's fork, which the lead's clone reads only as the pull request they named.
test("a push through AI-DLC to the builder's fork between the question and the yes: the yes says that it changed", () => {
  const { home, alice, record } = signedOff({ signed: false });
  branchGone(home);
  byHand(alice, FIX, "refs/pull/41/head");
  const named = run(UNIT, ["merged", "refunds", "--repo", ".", "--pull-request", "41", "--person-words", "pull request 41 is refunds"], home.dir);
  expect(named.status, named.out).toBe(0);
  expect(next(home.dir).ask_type).toBe("unit-signoff");
  const fork = join(tempDir("fork"), "fork.git");
  git(tempDir("fork-parent"), ["init", "-q", "--bare", "-b", "main", fork]);
  git(alice, ["remote", "add", "fork", fork]);
  git(alice, ["config", "remote.pushDefault", "fork"]);
  pushesAgain(alice, record, { "src/refunds.ts": 'export const built = "refunds, again";\n' });
  git(home.remote, ["fetch", "-q", fork, "+refs/heads/refunds:refs/pull/41/head"]);
  expect(signs(home)).toBe("Signed off refunds; it counts as done once every repo it changed has merged. " +
    "refunds changed after I asked you, so your sign-off counts for what is there now.");
});
