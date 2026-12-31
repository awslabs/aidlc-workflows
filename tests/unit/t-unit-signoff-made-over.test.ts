// covers: function:codeWentIn, function:copyIsBefore
//
// The Unit's branch is made over outside AI-DLC, by the builder's own git or by the host's button that rebases it onto
// main, so the commit on record is no longer beneath it. Whether the lead's copy of such a branch is from before the last
// push or after it shows only in what it has: they are asked about what nobody signed, and not again about what they did.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AS_SIGNED, asked, askedThenDone, branchDeleted, byHand, cloneOn, editedOnTheWayIn, type Files, FIX, type Home, isDone, looks,
  merges, NEW_FILE, NOT_MERGED, noticesOf, pushesAgain, rebaseOnHost, recordedHead, rewrites, saysMerged, SHARED_FILE, shown,
  signedOff, signs, withLine,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, git, next } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const FIRST = "refunds came back from alice: the repo not merged yet. Sign it off?";
const MADE_OVER = { "src/refunds.ts": 'export const built = "refunds, made over";\n' };

const notInTheClone = (home: Home, commit: string): void =>
  expect(spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: home.dir }).status).not.toBe(0);

describe("a branch made over by hand and signed off, and a push through AI-DLC on top of it before the lead looks", () => {
  function pushedOnTop(): ReturnType<typeof signedOff> {
    const unit = signedOff();
    rewrites(unit.home, unit.alice, MADE_OVER);
    looks(unit.home, NOT_MERGED);
    looks(unit.home);
    return unit;
  }

  for (const how of ["fast-forward", "rebase"] as const) {
    test(`merged (${how}): is asked about`, () => {
      const { home, alice, record } = pushedOnTop();
      pushesAgain(alice, record, FIX);
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
    });
  }

  test("taken back by hand, a file added after that, merged (rebase): is asked about", () => {
    const { home, alice, record } = pushedOnTop();
    pushesAgain(alice, record, FIX);
    byHand(alice, MADE_OVER);
    byHand(alice, NEW_FILE);
    merges(home, "rebase");
    branchDeleted(home);
    askedThenDone(home);
  });

  for (const how of ["rebase", "squash"] as const) {
    test(`the branch merged by a fast-forward before that push, and the push merged after it (${how}): is asked about`, () => {
      const { home, alice, record } = pushedOnTop();
      merges(home, "fast-forward");
      pushesAgain(alice, record, FIX);
      merges(home, how);
      branchDeleted(home);
      askedThenDone(home);
    });
  }
});

describe("a branch the lead's look cannot fetch, or that was put back", () => {
  test("a push through AI-DLC whose branch is deleted before any merge: is asked about at once", () => {
    const { home, alice, record } = signedOff();
    looks(home);
    pushesAgain(alice, record, FIX);
    branchDeleted(home);
    looks(home, NOT_MERGED);
  });

  test("the first sign-off given then is of that push: not asked again once it is merged", () => {
    const { home, alice, record } = signedOff({ signed: false });
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    pushesAgain(alice, record, FIX);
    const pushed = git(home.remote, ["rev-parse", "refunds"]);
    branchDeleted(home);
    signs(home);
    git(home.remote, ["update-ref", "refs/heads/main", pushed]);
    isDone(home);
  });

  test("put back by force to the commit they signed, the last push still on the record: is asked about", () => {
    const { home, alice, record } = signedOff();
    looks(home);
    const signedAt = git(alice, ["rev-parse", "origin/refunds"]);
    pushesAgain(alice, record, FIX);
    git(alice, ["push", "-q", "--force", "origin", `${signedAt}:refs/heads/refunds`]);
    looks(home, NOT_MERGED);
  });
});

describe("the last push made over by hand", () => {
  for (const how of ["fast-forward", "rebase"] as const) {
    for (const signed of [false, true]) {
      test(`its commit made again and a line changed after it, ${signed ? "signed off so" : "not looked at"}, merged (${how}): ${signed ? "not asked again" : "is asked about"}`, () => {
        const { home, alice, record } = signedOff();
        const first = git(alice, ["rev-parse", "origin/refunds"]);
        pushesAgain(alice, record, NEW_FILE);
        looks(home, NOT_MERGED);
        looks(home);
        git(alice, ["reset", "-q", "--soft", first]);
        git(alice, ["commit", "-q", "-m", "refunds, made again"]);
        git(alice, ["push", "-q", "--force", "origin", "HEAD:refs/heads/refunds"]);
        byHand(alice, MADE_OVER);
        if (signed) looks(home, NOT_MERGED);
        merges(home, how);
        if (!signed) return askedThenDone(home);
        branchDeleted(home);
        isDone(home);
      });
    }
  }

  // The push is no commit of its own any more: its change went into another one before the lead's clone had it.
  function melted(alice: string, record: string, files: Files): void {
    const first = git(alice, ["rev-parse", "origin/refunds"]);
    pushesAgain(alice, record, NEW_FILE);
    git(alice, ["reset", "-q", "--hard", first]);
    for (const [path, text] of Object.entries({ ...NEW_FILE, ...files })) writeFileSync(join(alice, path), text);
    git(alice, ["add", "-A", "--", "src"]);
    git(alice, ["commit", "-q", "-m", "refunds, made over"]);
    git(alice, ["push", "-q", "--force", "origin", "HEAD:refs/heads/refunds"]);
  }

  test("melted into one commit with a file more, signed off so, merged (rebase): not asked again", () => {
    const { home, alice, record } = signedOff();
    melted(alice, record, { "src/more.ts": "export const more = 1;\n" });
    looks(home, NOT_MERGED);
    merges(home, "rebase");
    branchDeleted(home);
    isDone(home);
  });

  test("melted into one commit with a line changed, signed off so, squashed: the board names the commit, and after the lead's yes nothing more is asked", () => {
    const { home, alice, record } = signedOff();
    melted(alice, record, MADE_OVER);
    looks(home, NOT_MERGED);
    merges(home, "squash");
    branchDeleted(home);
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    expect(noticesOf(step)).toContain('"refunds (squashed)" changing every file of refunds; if that is refunds merged, say so.');
    saysMerged(home);
    isDone(home);
  });
});

describe("the host's button that rebases the branch onto main", () => {
  for (const how of ["rebase", "fast-forward"] as const) {
    test(`nobody changes a line, merged (${how}): not asked again`, () => {
      const { home } = signedOff();
      looks(home);
      rebaseOnHost(home.remote);
      looks(home);
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });

    test(`after a line by hand they signed, merged (${how}): not asked again`, () => {
      const { home, alice } = signedOff();
      byHand(alice, FIX);
      looks(home, NOT_MERGED);
      rebaseOnHost(home.remote);
      looks(home);
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });

    test(`after a line by hand nobody signed, merged (${how}) with the branch still there: is asked about`, () => {
      const { home, alice } = signedOff();
      looks(home);
      byHand(alice, FIX);
      rebaseOnHost(home.remote);
      merges(home, how);
      askedThenDone(home);
    });
  }

  for (const how of ["merge", "squash", "rebase"] as const) {
    test(`onto a main that changed one of the Unit's files, signed off so, merged (${how}): not asked again`, () => {
      const { home } = signedOff(SHARED_FILE);
      looks(home);
      byHand(cloneOn(home, "main"), { "src/refunds.ts": withLine(29, 'export const line29 = "main";') }, "refs/heads/main");
      rebaseOnHost(home.remote);
      looks(home, NOT_MERGED);
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });
  }

  // The lead's clone never had the commit on record.
  for (const deleted of [false, true]) {
    test(`before the lead's first look, a file added by hand after their yes, merged by a merge commit, ${deleted ? "the branch deleted" : "the branch still there"}: is asked about`, () => {
      const { home } = signedOff({ signed: false });
      rebaseOnHost(home.remote);
      looks(home, FIRST);
      notInTheClone(home, recordedHead(home));
      byHand(cloneOn(home, "refunds"), NEW_FILE);
      merges(home, "merge");
      if (deleted) branchDeleted(home);
      askedThenDone(home);
    });
  }

  test("before the lead's clone had the push, a line changed and a file left out by hand, signed off so, merged (rebase): not asked again", () => {
    const { home, alice, record } = signedOff();
    pushesAgain(alice, record, { ...FIX, ...NEW_FILE });
    rebaseOnHost(home.remote);
    const dir = cloneOn(home, "refunds");
    git(dir, ["rm", "-q", "src/totals.ts"]);
    byHand(dir, MADE_OVER);
    looks(home, NOT_MERGED);
    notInTheClone(home, recordedHead(home));
    merges(home, "rebase");
    branchDeleted(home);
    isDone(home);
  });

  for (const signed of [false, true]) {
    test(`and the last push taken back by hand on it, ${signed ? "to what the lead signed" : "which the lead had signed"}, merged (rebase): ${signed ? "not asked again" : "is asked about"}`, () => {
      const { home, alice, record } = signedOff();
      looks(home);
      pushesAgain(alice, record, FIX);
      if (!signed) {
        looks(home, NOT_MERGED);
        looks(home);
      }
      rebaseOnHost(home.remote);
      byHand(cloneOn(home, "refunds"), AS_SIGNED);
      if (signed) looks(home);
      merges(home, "rebase");
      if (!signed) return askedThenDone(home);
      branchDeleted(home);
      isDone(home);
    });
  }

  test("after a line by hand, in a clone of the lead that never had the signed commit, the merge edited on the way in: the lead's word that it merged brings the question", () => {
    const { home, alice, record } = signedOff();
    pushesAgain(alice, record, NEW_FILE);
    looks(home, NOT_MERGED);
    const signedAt = recordedHead(home);
    git(home.dir, ["update-ref", "-d", "refs/remotes/origin/refunds"]);
    spawnSync("git", ["update-ref", "-d", "FETCH_HEAD"], { cwd: home.dir });
    git(home.dir, ["reflog", "expire", "--expire=now", "--all"]);
    git(home.dir, ["gc", "-q", "--prune=now"]);
    notInTheClone(home, signedAt);
    byHand(alice, FIX);
    rebaseOnHost(home.remote);
    // Asked there about the line by hand, and not answered.
    expect(asked(next(home.dir))).toEqual(["unit-signoff", NOT_MERGED]);
    editedOnTheWayIn(home, { ...FIX, ...NEW_FILE });
    branchDeleted(home);
    saysMerged(home);
    askedThenDone(home);
  });
});
