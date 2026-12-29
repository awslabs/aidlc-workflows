// covers: subcommand:aidlc-unit:sign-off, subcommand:aidlc-unit:merged, function:mergedAsReadHere
//
// Everyone who reads the lead's sign-off after a later commit on the Unit's branch reads it the same way: a teammate's
// take, the lead's word that it merged, an unattended run, the answer itself, and every look after the second yes.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { renameSync } from "node:fs";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import { aliceLooks, asked, byHand, FIX, isDone, MERGED, merges, NOT_MERGED, shown, signedOff, signs, wordOf } from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, cloneOf, ENV, next, ORCH, run, takeIn, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

describe("a commit pushed by hand after the sign-off", () => {
  test("opens no Unit that waits on it for a teammate before the lead signs off again", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    merges(home, "merge");
    const bea = cloneOf(home.remote, "bea");
    const take = takeIn("analytics", ["reporting", "--plan", fixtureIntentId8(home.dir), "--from", home.remote], bea);
    expect(take.status, take.out).not.toBe(0);
    expect(take.out).toContain("reporting waits on refunds");
  });

  test("keeps the Unit open where the lead counts the merge by their word", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    const said = run(UNIT, ["merged", "refunds", "--repo", ".", "--person-words", "merged by hand"], home.dir);
    expect(said.status, said.out).toBe(0);
    expect(wordOf(home).done).toBeUndefined();
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", MERGED]);
  });

  test("signed off again, is not asked about once the builder's AI-DLC reads it or pushes it as it is", () => {
    const { home, alice } = signedOff();
    byHand(alice, { ...FIX, "src/totals.ts": "export const totals = 1;\n" });
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    signs(home);
    aliceLooks(alice);
    expect(next(home.dir).ask_type).toBeUndefined();
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(next(home.dir).ask_type).toBeUndefined();
    merges(home, "merge");
    isDone(home);
  });

  test("between the question and the answer: the sign-off is for what is there now and says so, and is not asked for again", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    byHand(alice, { "src/refunds.ts": 'export const built = "refunds, fixed twice";\n' });
    expect(signs(home)).toBe("Signed off refunds; it counts as done once every repo it changed has merged. " +
      "refunds changed after I asked you, so your sign-off counts for what is there now.");
    expect(next(home.dir).ask_type).toBeUndefined();
    merges(home, "merge");
    isDone(home);
  });

  test("signed off again, is not asked about where the shared repository does not answer", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    signs(home);
    renameSync(home.remote, `${home.remote}-away`);
    const away = next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "t-later-commit-away" }, [], ORCH, { lookAgain: false });
    renameSync(`${home.remote}-away`, home.remote);
    expect(away.ask_type, shown(away)).toBeUndefined();
  });

  test("while the sign-off was switched off, is asked about once it is on again", () => {
    const { home, alice } = signedOff();
    expect(run(UNIT, ["lead-sign-off", "off"], home.dir).status).toBe(0);
    byHand(alice, FIX);
    expect(next(home.dir).ask_type).toBeUndefined();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
  });

  test("in an unattended run is not asked: the board says it waits for the lead", () => {
    const { home, alice } = signedOff();
    byHand(alice, FIX);
    merges(home, "merge");
    const step = next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "t-later-commit-unattended", AIDLC_UNATTENDED: "1" });
    expect(step.kind, shown(step)).toBe("print");
    expect(String(step.narration)).toContain("built by alice, the repo merged, waiting for your sign-off");
    expect(wordOf(home).done).toBeUndefined();
  });
});
