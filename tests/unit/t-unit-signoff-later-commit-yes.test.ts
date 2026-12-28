// covers: subcommand:aidlc-unit:sign-off, function:checkTeamResults, function:unitsStillOpenLine
//
// The lead's yes to a commit made by hand ends the question: no later look asks for it again, whichever way it is
// merged, also before the lead ever signed, with its branch gone, after a look that failed, and in the line a move past
// the Unit stages says. The one case that is asked once more is where nothing git has shows what was signed off.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import { builtHere } from "../harness/own-repo-teams.ts";
import {
  asked, branchDeleted, branchGone, byHand, FIX, isDone, MERGED, merges, NEW_FILE, noticesOf, rewrites, shown, signedOff, signs, signsHandCommit,
  wordOf,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, cloneOf, ENV, git, hook, next, ORCH, personsChat, run, tempDir, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

// The question of a result that came back merged, before any sign-off of it.
const FIRST_MERGED = "refunds came back from alice: the repo merged. Sign it off?";

describe("a commit by hand the lead signed off", () => {
  for (const how of ["merge", "squash", "rebase", "fast-forward"] as const) {
    test(`merged (${how}) with its branch deleted on the host: not asked again, and done`, () => {
      const { home, alice } = signedOff({ signed: false });
      signsHandCommit(home, alice);
      merges(home, how);
      branchDeleted(home);
      isDone(home);
    });
  }

  test("merged by a merge commit, the branch and git's copy of it gone: not asked again, and done", () => {
    const { home, alice } = signedOff({ signed: false });
    signsHandCommit(home, alice);
    merges(home, "merge");
    branchGone(home);
    isDone(home);
  });

  // The lead's first look finds the hand commit merged already: one question, and the yes is for what went in.
  for (const how of ["merge", "squash"] as const) {
    test(`merged (${how}) before the lead ever signed: asked once, and done`, () => {
      const { home, alice } = signedOff({ signed: false });
      byHand(alice, FIX);
      merges(home, how);
      const step = next(home.dir);
      expect(asked(step), shown(step)).toEqual(["unit-signoff", FIRST_MERGED]);
      signs(home);
      isDone(home);
    });
  }

  test("that comes after the merge, between the question and the first yes: no part of what went in, so not said and not asked again", () => {
    const { home, alice } = signedOff({ signed: false });
    merges(home, "merge");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", FIRST_MERGED]);
    byHand(alice, FIX);
    expect(signs(home)).toBe("Signed off refunds; every repo it changed has merged, so it is done.");
    isDone(home);
  });

  // Neither main nor any copy of the branch shows which commit was signed off, and the sign-off keeps a checksum only,
  // so it cannot be told from a result that moved on after it. The safe side is to ask, once.
  for (const how of ["rebase", "fast-forward"] as const) {
    test(`merged (${how}), the branch and git's copy of it gone: asked once more, and that yes holds`, () => {
      const { home, alice } = signedOff({ signed: false });
      signsHandCommit(home, alice);
      merges(home, how);
      branchGone(home);
      const step = next(home.dir);
      expect(asked(step), shown(step)).toEqual(["unit-signoff", MERGED]);
      signs(home);
      isDone(home);
    });
  }

  test("on a branch made over, squashed: the board names the commit, the lead's word counts it, and nothing is asked again", () => {
    const { home, alice } = signedOff({ signed: false });
    rewrites(home, alice, FIX);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    signs(home);
    merges(home, "squash");
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    expect(noticesOf(step), shown(step)).toContain("changing every file of refunds; if that is refunds merged, say so.");
    const said = run(UNIT, ["merged", "refunds", "--repo", ".", "--person-words", "yes, that is it"], home.dir);
    expect(said.status, said.out).toBe(0);
    expect(wordOf(home).done).toBe(true);
    isDone(home);
  });

  test("with a new file on a branch made over, then pushed through AI-DLC as it is: not asked again", () => {
    const { home, alice } = signedOff({ signed: false });
    rewrites(home, alice, NEW_FILE);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    signs(home);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    merges(home, "merge");
    isDone(home);
  });

  // The lead's git has no branch of the fork, so only the host can say what the pull request has.
  test("on the builder's fork, where the lead named the pull request: not asked again, also where the host does not answer", () => {
    const { home, alice } = signedOff({ signed: false });
    branchGone(home);
    byHand(alice, FIX, "refs/pull/41/head");
    const named = run(UNIT, ["merged", "refunds", "--repo", ".", "--pull-request", "41", "--person-words", "pull request 41 is refunds"], home.dir);
    expect(named.status, named.out).toBe(0);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    expect(signs(home)).toBe("Signed off refunds; it counts as done once every repo it changed has merged.");
    renameSync(home.remote, `${home.remote}-away`);
    const away = next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "t-later-commit-away" }, [], ORCH, { lookAgain: false });
    renameSync(`${home.remote}-away`, home.remote);
    expect(away.ask_type, shown(away)).toBeUndefined();
    const back = next(home.dir);
    expect(back.ask_type, shown(back)).toBeUndefined();
  });

  // checkout-ui's record, read before refunds', lost its list of files, so the look stops there. It is turned down, so
  // the lead has no question about it.
  test("is not asked about again at a look that fails before it reads the Unit", () => {
    const { home, alice } = signedOff({ signed: false });
    const bea = cloneOf(home.remote, "bea");
    builtHere(bea, "checkout-ui", "checkout.ts", "web");
    expect(run(UNIT, ["push"], bea).status).toBe(0);
    const down = run(UNIT, ["turned-down", "checkout-ui", "--repo", ".", "--person-words", "not this layout"], home.dir);
    expect(down.status, down.out).toBe(0);
    signsHandCommit(home, alice);
    const ref = `refs/aidlc/claims/${fixtureIntentId8(home.dir)}/checkout-ui`;
    const dir = join(tempDir("record"), "repo");
    git(tempDir("record-parent"), ["clone", "-q", home.remote, dir]);
    git(dir, ["config", "user.name", "bea"]);
    git(dir, ["config", "user.email", "bea@example.test"]);
    git(dir, ["fetch", "-q", "origin", ref]);
    git(dir, ["switch", "-q", "--detach", "FETCH_HEAD"]);
    const record = JSON.parse(git(dir, ["show", "HEAD:unit.json"])) as { result: { repos: Array<{ paths?: unknown }> } };
    delete record.result.repos[0].paths;
    writeFileSync(join(dir, "unit.json"), `${JSON.stringify(record, null, 2)}\n`);
    git(dir, ["commit", "-q", "-am", "a record with no list of files"]);
    git(dir, ["push", "-q", "origin", `HEAD:${ref}`]);
    const step = next(home.dir);
    expect(noticesOf(step), shown(step)).toContain("The Units' results could not be checked just now");
    expect(step.ask_type, shown(step)).toBeUndefined();
  });

  // The move says who still lands and who waits, from the plan as it stands right after the yes: the merge is on it from
  // the look that asked, and done is not yet.
  test("is not said to wait for the sign-off by a move past the Unit stages right after the yes", () => {
    const { home, alice } = signedOff({ signed: false });
    const session = "t-later-commit-move";
    byHand(alice, FIX);
    merges(home, "merge");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", FIRST_MERGED]);
    signs(home);
    const said = hook(home.dir, personsChat(session), {
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: "Move main on to Build and Test now; the teams keep building their Units.",
    });
    expect(said.status, said.out).toBe(0);
    const moved = next(home.dir, personsChat(session), ["--stage", "build-and-test"]);
    expect(noticesOf(moved), shown(moved)).toContain("Moved to Build and Test.");
    expect(noticesOf(moved)).not.toContain("refunds waits for your sign-off");
  });
});
