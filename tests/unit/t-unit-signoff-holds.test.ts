// covers: function:checkTeamResults, function:resultAtTip, function:aidlcOwnedSourceKey
//
// What keeps the lead's sign-off: a push that changes none of the Unit's code (AI-DLC's own files, what main brought),
// also once the builder's AI-DLC has read the branch, before the merge or after it. A tool AI-DLC does not run in here
// yet is the one case where its root files count as code. With the sign-off off nothing is asked at all, and a merge is
// found also where AI-DLC's own files went in with the Unit's code.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import {
  aliceLooks, asked, byHand, type Files, FIX, isDone, merges, NOT_MERGED, noticesOf, rebaseOnHost, shown, signedOff, signs,
  updateBranchOnHost, wordOf,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, next } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const thenLooks = (looks: boolean): string => (looks ? ", then a step of the builder inside the Unit" : "");

const OWN_FILES = { ".claude/skills/test-pro-validation/SKILL.md": "# Validation\n", ".claude/settings.json": "{}\n" };

describe("a push that changes none of the Unit's code after the sign-off", () => {
  for (const looks of [false, true]) {
    test(`AI-DLC's own files${thenLooks(looks)}: not asked, and done at the merge`, () => {
      const { home, alice } = signedOff();
      byHand(alice, OWN_FILES);
      if (looks) aliceLooks(alice);
      expect(next(home.dir).ask_type).toBeUndefined();
      merges(home, "merge");
      isDone(home);
    });

    test(`the host's Update branch${thenLooks(looks)}: not asked, and done at the merge`, () => {
      const { home, alice } = signedOff();
      updateBranchOnHost(home.remote);
      if (looks) aliceLooks(alice);
      expect(next(home.dir).ask_type).toBeUndefined();
      merges(home, "merge");
      isDone(home);
    });
  }

  // The builder's look then reads a branch that main already has.
  for (const how of ["merge", "fast-forward"] as const) {
    test(`the host's Update branch, merged (${how}), then a step of the builder before the lead's: not asked, and done`, () => {
      const { home, alice } = signedOff();
      updateBranchOnHost(home.remote);
      merges(home, how);
      aliceLooks(alice);
      isDone(home);
    });
  }

  test("the host's Update branch where the team merges into develop, then a step of the builder inside the Unit: not asked", () => {
    const { home, alice } = signedOff({ into: "develop" });
    updateBranchOnHost(home.remote, { "DEVELOP-ONLY.md": "On develop.\n" }, "develop");
    aliceLooks(alice);
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
  });

  // After the fast-forward the branch's own line is main's, so what main brought cannot be told by where the two part.
  for (const how of ["merge", "fast-forward"] as const) {
    test(`the host's rebase onto a main that moved on, merged (${how}): not asked, and done at the merge`, () => {
      const { home } = signedOff();
      rebaseOnHost(home.remote);
      expect(next(home.dir).ask_type).toBeUndefined();
      merges(home, how);
      isDone(home);
    });
  }
});

describe("AI-DLC's own root file of a tool", () => {
  // What tells AI-DLC that Codex CLI is set up in a project, and which root files it writes into there.
  const CODEX: Files = Object.fromEntries(["aidlc-stamp.json", "harness.json", "aidlc-projection.json"].map((name) => {
    const path = [".codex", "tools", "data", name];
    return [path.join("/"), readFileSync(join(REPO_ROOT, "dist", "codex", ...path), "utf-8")];
  }));
  const ROOT_FILE = { "AGENTS.md": "# AI-DLC, its own part\n" };

  for (const looks of [false, true]) {
    test(`that main has${thenLooks(looks)}: not asked, and done at the merge`, () => {
      const { home, alice } = signedOff({ onMain: CODEX });
      byHand(alice, ROOT_FILE);
      if (looks) aliceLooks(alice);
      const step = next(home.dir);
      expect(step.ask_type, shown(step)).toBeUndefined();
      merges(home, "merge");
      isDone(home);
    });
  }

  // The lead's project does not know the tool yet, so its root file reads as code there.
  test("whose folder is new on that very branch: asked once, and that yes holds", () => {
    const { home, alice } = signedOff();
    byHand(alice, { ...CODEX, ...ROOT_FILE });
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff", NOT_MERGED]);
    signs(home);
    merges(home, "merge");
    isDone(home);
  });
});

test("with the lead's sign-off off, a commit pushed by hand changes nothing: the Unit is done at the merge", () => {
  const { home, alice } = signedOff({ signOff: false });
  byHand(alice, FIX);
  merges(home, "merge");
  isDone(home);
});

// The files on record prove each of these merges but one; a step of the builder records the fix without AI-DLC's own
// files. A squash of a fix that no such step recorded is proved by the branch's later commit, read without them too.
describe("with the lead's sign-off off, AI-DLC's own files pushed by hand", () => {
  for (const [what, files] of [["alone", OWN_FILES], ["with a fix to the Unit's code", { ...OWN_FILES, ...FIX }]] as const) {
    for (const how of ["squash", "rebase"] as const) {
      for (const looks of [false, true]) {
        test(`${what}${thenLooks(looks)}, merged (${how}): nothing asked, and the Unit is done at the merge`, () => {
          const { home, alice } = signedOff({ signOff: false });
          byHand(alice, files);
          if (looks) aliceLooks(alice);
          const before = next(home.dir);
          expect(before.ask_type, shown(before)).toBeUndefined();
          expect(wordOf(home).done, shown(before)).toBeUndefined();
          merges(home, how);
          const after = next(home.dir);
          expect(after.ask_type, shown(after)).toBeUndefined();
          expect(noticesOf(after)).toContain("refunds is merged in the repo. Written on the plan.");
          expect(wordOf(home).done).toBe(true);
        });
      }
    }
  }
});
