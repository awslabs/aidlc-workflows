// covers: function:codeWentIn, function:copyIsBefore
//
// After the lead's sign-off the Unit's code goes back to an earlier state: a push through AI-DLC taken back by hand, by one
// more push, or on main. git then finds the code they signed in main again, or finds the Unit's record at an earlier push,
// while something nobody signed is there too. The lead is asked about what is there, and not where it is what they signed.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  AS_SIGNED, askedThenDone, branchCopy, branchDeleted, byHand, cloneOn, FIX, type Home, isDone, looks, merges, NEW_FILE, NOT_MERGED,
  pushesAgain, rebaseOnHost, recordedHead, SHARED_FILE, signedOff, withLine,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, commitOnHost, git } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const FIRST = "refunds came back from alice: the repo not merged yet. Sign it off?";

describe("a push through AI-DLC after the sign-off, all before the lead looks", () => {
  for (const how of ["fast-forward", "rebase"] as const) {
    test(`taken back by hand, a file added in a commit after that, merged (${how}): is asked about`, () => {
      const { home, alice, record } = signedOff();
      looks(home);
      pushesAgain(alice, record, FIX);
      byHand(alice, AS_SIGNED);
      byHand(alice, NEW_FILE);
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
    });
  }

  // The lead's copy of the branch is past the last commit on the record they signed: AI-DLC's own commit of its record
  // after a push, or a commit by hand. A commit by hand they have not seen takes its place on the record at the next push.
  for (const signedByHand of [false, true]) {
    test(`on top of a commit by hand they have not seen, all of it taken back by hand to ${signedByHand ? "the commit by hand" : "the push"} they signed, a file added after that, merged (rebase): is asked about`, () => {
      const { home, alice, record } = signedOff();
      const signed = signedByHand ? { "src/refunds.ts": 'export const built = "refunds, by hand";\n' } : AS_SIGNED;
      if (signedByHand) {
        byHand(alice, signed);
        looks(home, NOT_MERGED);
      }
      looks(home);
      expect(branchCopy(home)).not.toBe(recordedHead(home));
      byHand(alice, { "src/refunds.ts": 'export const built = "refunds, one more by hand";\n' });
      pushesAgain(alice, record, FIX);
      byHand(alice, signed);
      byHand(alice, NEW_FILE);
      merges(home, "rebase");
      branchDeleted(home);
      askedThenDone(home);
    });
  }

  test("squashed, and the commit they signed merged into main after it, the file the push added still there: is asked about", () => {
    const { home, alice, record } = signedOff();
    looks(home);
    const signedAt = branchCopy(home);
    pushesAgain(alice, record, { ...FIX, ...NEW_FILE });
    merges(home, "squash");
    const dir = cloneOn(home, "main");
    branchDeleted(home);
    git(dir, ["merge", "-q", "--no-ff", "-X", "theirs", "-m", "the branch as it was", signedAt]);
    git(dir, ["push", "-q", "origin", "HEAD:main"]);
    expect(git(home.remote, ["diff", "--name-only", signedAt, "main", "--", "src"])).toBe("src/totals.ts");
    askedThenDone(home);
  });

  for (const again of [false, true]) {
    test(`squashed and put back by a commit on main${again ? ", which the next one there changes again" : ""}: is asked about`, () => {
      const { home, alice, record } = signedOff();
      looks(home);
      pushesAgain(alice, record, FIX);
      merges(home, "squash");
      branchDeleted(home);
      commitOnHost(home.remote, "main", AS_SIGNED, "back to how it was");
      if (again) commitOnHost(home.remote, "main", { "src/refunds.ts": 'export const built = "refunds, on main";\n' }, "changed on main");
      askedThenDone(home);
    });
  }

  test("squashed with a file added, and a commit on main takes all of it back: is asked about", () => {
    const { home, alice, record } = signedOff();
    looks(home);
    pushesAgain(alice, record, { ...FIX, ...NEW_FILE });
    merges(home, "squash");
    branchDeleted(home);
    const dir = cloneOn(home, "main");
    git(dir, ["rm", "-q", "src/totals.ts"]);
    byHand(dir, AS_SIGNED, "refs/heads/main");
    askedThenDone(home);
  });

  for (const first of ["fast-forward", "merge"] as const) {
    test(`after the Unit was merged (${first}), merged by a merge commit, and put back by hand on the branch alone: is asked about`, () => {
      const { home, alice, record } = signedOff();
      looks(home);
      merges(home, first);
      pushesAgain(alice, record, FIX);
      merges(home, "merge");
      byHand(alice, AS_SIGNED);
      askedThenDone(home);
    });
  }
});

describe("a push through AI-DLC that goes back to an earlier state, its branch deleted before the lead looks", () => {
  for (const how of ["fast-forward", "rebase"] as const) {
    test(`it takes back the push they signed last, merged (${how}): is asked about`, () => {
      const { home, alice, record } = signedOff();
      pushesAgain(alice, record, FIX);
      looks(home, NOT_MERGED);
      looks(home);
      pushesAgain(alice, record, AS_SIGNED);
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
    });
  }

  test("it takes back a line by hand they signed and another after it, merged (rebase): is asked about", () => {
    const { home, alice, record } = signedOff();
    byHand(alice, FIX);
    looks(home, NOT_MERGED);
    looks(home);
    byHand(alice, { "src/refunds.ts": 'export const built = "refunds, fixed twice";\n' });
    pushesAgain(alice, record, AS_SIGNED);
    merges(home, "rebase");
    branchDeleted(home);
    askedThenDone(home);
  });

  test("it only takes a file out, merged (rebase): is asked about", () => {
    const { home, alice, record } = signedOff({ signed: false });
    pushesAgain(alice, record, NEW_FILE);
    looks(home, FIRST);
    looks(home);
    pushesAgain(alice, record, {}, ["src/totals.ts"]);
    merges(home, "rebase");
    branchDeleted(home);
    expect(git(home.remote, ["ls-tree", "-r", "--name-only", "main", "--", "src/totals.ts"])).toBe("");
    askedThenDone(home);
  });

  test("it only puts a file back as the Unit found it, merged (rebase): is asked about", () => {
    const { home, alice, record } = signedOff({ signed: false, onMain: { "src/shared.ts": "export const shared = 1;\n" } });
    pushesAgain(alice, record, { "src/shared.ts": "export const shared = 2;\n" });
    looks(home, FIRST);
    looks(home);
    pushesAgain(alice, record, { "src/shared.ts": "export const shared = 1;\n" });
    merges(home, "rebase");
    branchDeleted(home);
    askedThenDone(home);
  });
});

// The branch is new commits then, none of them on the Unit's record, so the lead's copy of it has what the push goes back to
// and nothing on record beneath it. It lies beneath that push all the same.
describe("a push through AI-DLC that goes back, on a branch the host rebased and the lead has looked at", () => {
  function rebasedAndSeen(home: Home, alice: string): void {
    rebaseOnHost(home.remote);
    looks(home);
    git(alice, ["fetch", "-q", "origin"]);
    git(alice, ["reset", "-q", "--hard", "origin/refunds"]);
  }

  test("it takes back the push they signed last, merged (fast-forward), the branch deleted: is asked about", () => {
    const { home, alice, record } = signedOff();
    pushesAgain(alice, record, FIX);
    looks(home, NOT_MERGED);
    rebasedAndSeen(home, alice);
    pushesAgain(alice, record, AS_SIGNED);
    merges(home, "fast-forward");
    branchDeleted(home);
    askedThenDone(home);
  });

  test("it only takes a file out, merged (fast-forward), the branch deleted: is asked about", () => {
    const { home, alice, record } = signedOff({ signed: false });
    pushesAgain(alice, record, NEW_FILE);
    looks(home, FIRST);
    rebasedAndSeen(home, alice);
    pushesAgain(alice, record, {}, ["src/totals.ts"]);
    merges(home, "fast-forward");
    branchDeleted(home);
    askedThenDone(home);
  });

  // git compares two changes with their white space left aside, so by a rebase merge or a squash such a push reads as the
  // change the lead signed. White space inside a line can be another text or another expression.
  for (const how of ["fast-forward", "rebase", "squash"] as const) {
    test(`it only puts spaces before a line, merged (${how}), the branch deleted: is asked about`, () => {
      const { home, alice, record } = signedOff();
      rebasedAndSeen(home, alice);
      pushesAgain(alice, record, { "src/refunds.ts": `  ${AS_SIGNED["src/refunds.ts"]}` });
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
    });
  }

  test("it only puts a space into a string, squashed, the branch deleted: is asked about", () => {
    const { home, alice, record } = signedOff();
    rebasedAndSeen(home, alice);
    pushesAgain(alice, record, { "src/refunds.ts": 'export const built = "ref unds";\n' });
    merges(home, "squash");
    branchDeleted(home);
    askedThenDone(home);
  });

  test("it only puts spaces before a line, a file added by hand after it, squashed, the branch deleted: is asked about", () => {
    const { home, alice, record } = signedOff();
    rebasedAndSeen(home, alice);
    pushesAgain(alice, record, { "src/refunds.ts": `  ${AS_SIGNED["src/refunds.ts"]}` });
    byHand(alice, NEW_FILE);
    merges(home, "squash");
    branchDeleted(home);
    askedThenDone(home);
  });
});

test("a push through AI-DLC back to a commit by hand from before the one they signed, merged (fast-forward), the branch deleted: is asked about", () => {
  const { home, alice, record } = signedOff();
  const first = { "src/refunds.ts": 'export const built = "refunds, by hand";\n' };
  looks(home);
  byHand(alice, first);
  byHand(alice, FIX);
  looks(home, NOT_MERGED);
  byHand(alice, { "src/refunds.ts": 'export const built = "refunds, by hand again";\n' });
  pushesAgain(alice, record, first);
  merges(home, "fast-forward");
  branchDeleted(home);
  askedThenDone(home);
});

describe("a commit by hand that goes back to an earlier state", () => {
  test("the whole Unit reverted after the sign-off, merged (rebase) with the branch still there: is asked about", () => {
    const { home, alice } = signedOff();
    looks(home);
    git(alice, ["rm", "-q", "src/refunds.ts"]);
    byHand(alice, {});
    merges(home, "rebase");
    askedThenDone(home);
  });

  for (const added of [false, true]) {
    test(`spaces put before a line on the branch alone, after a rebase merge${added ? " that took in a file added by hand as well: is asked about" : ": not asked again"}`, () => {
      const { home, alice } = signedOff();
      looks(home);
      if (added) byHand(alice, NEW_FILE);
      merges(home, "rebase");
      byHand(alice, { "src/refunds.ts": `  ${AS_SIGNED["src/refunds.ts"]}` });
      if (added) askedThenDone(home);
      else isDone(home);
    });
  }

  test("the whole Unit reverted on the branch alone, after a merge commit on a main that moved on: not asked again", () => {
    const { home, alice } = signedOff();
    looks(home);
    byHand(cloneOn(home, "main"), { "README.md": "# Fixture\n\nMoved on.\n" }, "refs/heads/main");
    merges(home, "merge");
    git(alice, ["rm", "-q", "src/refunds.ts"]);
    byHand(alice, {});
    isDone(home);
  });

  // main has its own line in the Unit's file, so git knows what went in by its change and not by its content.
  test("the last push taken back after the sign-off, main changing the same file meanwhile, merged (rebase): is asked about", () => {
    const { home, alice, record } = signedOff(SHARED_FILE);
    pushesAgain(alice, record, { "src/refunds.ts": withLine(2, 'export const line2 = "refunds, again";') });
    looks(home, NOT_MERGED);
    looks(home);
    byHand(alice, { "src/refunds.ts": SHARED_FILE.code });
    commitOnHost(home.remote, "main", { "src/refunds.ts": withLine(29, 'export const line29 = "main";') }, "main changes the same file");
    merges(home, "rebase");
    askedThenDone(home);
  });

  test("a push taken back to what was signed, main changing the same file meanwhile, the lead looks, merged (rebase): not asked again", () => {
    const { home, alice, record } = signedOff(SHARED_FILE);
    looks(home);
    pushesAgain(alice, record, { "src/refunds.ts": withLine(2, 'export const line2 = "refunds, one line fixed";') });
    byHand(alice, { "src/refunds.ts": SHARED_FILE.code });
    looks(home);
    commitOnHost(home.remote, "main", { "src/refunds.ts": withLine(29, 'export const line29 = "main";') }, "main changes the same file");
    merges(home, "rebase");
    branchDeleted(home);
    isDone(home);
  });

  for (const signed of [false, true]) {
    test(`a file taken out ${signed ? "and signed off so" : "after the sign-off"}, main changing the Unit's other file meanwhile, merged (rebase): ${signed ? "not asked again" : "is asked about"}`, () => {
      const { home, alice, record } = signedOff({ signed: false, ...SHARED_FILE });
      pushesAgain(alice, record, NEW_FILE);
      if (!signed) {
        looks(home, FIRST);
        looks(home);
      }
      git(alice, ["rm", "-q", "src/totals.ts"]);
      byHand(alice, {});
      if (signed) looks(home, FIRST);
      commitOnHost(home.remote, "main", { "src/refunds.ts": withLine(29, 'export const line29 = "main";') }, "main changes the other file");
      merges(home, "rebase");
      if (!signed) return askedThenDone(home);
      branchDeleted(home);
      isDone(home);
    });
  }

  test("a file taken out and a line changed in a commit after that, signed off so, merged (rebase): not asked again", () => {
    const { home, alice, record } = signedOff({ signed: false });
    pushesAgain(alice, record, NEW_FILE);
    git(alice, ["rm", "-q", "src/totals.ts"]);
    byHand(alice, {});
    byHand(alice, FIX);
    looks(home, FIRST);
    merges(home, "rebase");
    branchDeleted(home);
    isDone(home);
  });
});
