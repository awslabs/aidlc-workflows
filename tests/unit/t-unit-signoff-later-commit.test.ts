// covers: subcommand:aidlc-unit:sign-off, function:checkTeamResults, function:resultAtTip
//
// The lead's sign-off holds for the code that goes in: a commit that reaches the Unit's branch after it, whoever made
// it and however it was pushed, brings the question once more at the lead's next step. Merged before that step:
// t-unit-signoff-later-commit-merged. Everyone else who reads the sign-off: t-unit-signoff-later-commit-readers. After
// the lead's yes to such a commit: t-unit-signoff-later-commit-yes. Several repositories:
// t-unit-signoff-later-commit-repos. Past the Unit stages: t-unit-signoff-later-commit-past-stages. What keeps the
// sign-off: t-unit-signoff-holds. A changed file pushed through AI-DLC: t-unit-lead-signoff.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  asked, branchGone, byHand, FIX, isDone, madeOver, merges, NEW_FILE, NOT_MERGED, rewrites, shown, signedOff, signs, updateBranchOnHost,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, commitOnHost, ENV, finishBuild, git, next, run, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

describe("a commit on the Unit's branch after the sign-off", () => {
  test("pushed by hand, is asked about at the lead's next step, before the merge; signed off again, the Unit is done at the merge", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
    expect(signs(home)).toBe("Signed off refunds; it counts as done once every repo it changed has merged.");
    expect(next(home.dir).ask_type).toBeUndefined();
    merges(home, "merge");
    isDone(home);
  });

  // The build is finished, so the first plain /aidlc of a chat offers the next Unit and never looks at the branch.
  test("pushed by hand, is asked about too where the builder's new chat was offered the next Unit before the lead looked", () => {
    const { home, alice, record } = signedOff();
    finishBuild(record);
    byHand(alice, FIX);
    const offered = next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "t-later-commit-alice-new" });
    expect(((offered.choices ?? []) as Array<{ label: string }>).map((choice) => choice.label), shown(offered)).toContain("Start checkout-ui");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  test("made over from the Unit's commits and pushed by force, is asked about", () => {
    const { home, alice } = signedOff();
    rewrites(home, alice, FIX);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  test("made by a reviewer on the host, is asked about", () => {
    const { home } = signedOff();
    commitOnHost(home.remote, "refunds", FIX, "Apply suggestion");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  test("with a file AI-DLC did not build, carried there by a push through AI-DLC, is asked about", () => {
    const { home, alice } = signedOff();
    writeFileSync(join(alice, "src", "totals.ts"), NEW_FILE["src/totals.ts"]);
    git(alice, ["add", "src/totals.ts"]);
    git(alice, ["commit", "-q", "-m", "totals, by hand"]);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(git(home.remote, ["show", "refunds:src/totals.ts"])).toContain("totals");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  test("with a file AI-DLC did not build, on a branch made over that AI-DLC's push puts in place of the one before, is asked about", () => {
    const { home, alice } = signedOff();
    madeOver(alice, NEW_FILE);
    const replaced = run(UNIT, ["push", "--replace"], alice);
    expect(replaced.status, replaced.out).toBe(0);
    expect(git(home.remote, ["show", "refunds:src/totals.ts"])).toContain("totals");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  // The file goes in otherwise than it was signed off, though nobody touched the Unit's own line in it.
  test("that merges a main which changed one of the Unit's files too, is asked about", () => {
    const lines = Array.from({ length: 30 }, (_, at) => `export const line${at + 1} = ${at + 1};`);
    const withLine = (at: number, text: string): string => `${lines.map((line, i) => (i === at - 1 ? text : line)).join("\n")}\n`;
    const { home } = signedOff({
      onMain: { "src/refunds.ts": `${lines.join("\n")}\n` }, code: withLine(2, 'export const line2 = "refunds";'),
    });
    updateBranchOnHost(home.remote, { "src/refunds.ts": withLine(28, 'export const line28 = "main";') });
    const both = git(home.remote, ["show", "refunds:src/refunds.ts"]);
    expect([both.includes('"refunds"'), both.includes('"main"')]).toEqual([true, true]);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  // The branch is on the builder's fork, so the lead's own repository has only the pull request's head, which the lead's
  // look reads by the number they named.
  test("on the builder's fork, is asked about where the lead named the pull request", () => {
    const { home, alice } = signedOff();
    branchGone(home);
    byHand(alice, FIX, "refs/pull/41/head");
    const named = run(UNIT, ["merged", "refunds", "--repo", ".", "--pull-request", "41", "--person-words", "pull request 41 is refunds"], home.dir);
    expect(named.status, named.out).toBe(0);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });
});
