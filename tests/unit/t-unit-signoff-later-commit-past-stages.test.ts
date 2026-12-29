// covers: function:unitsStillOpenLine, function:checkTeamResults
//
// A commit made by hand after the lead's sign-off, where the lead's work has moved on past the Unit stages: while a
// stage is left the step that records the merge asks once more; once none is, no question can be put, so the work's end
// says that the Unit waits for the lead's sign-off, and never that it is still landing or done.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { nextInScopeStage } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { seededStateFile } from "../harness/fixtures.ts";
import { asked, byHand, FIX, type Home, MERGED, merges, shown, signedOff, signs, type Step, wordOf } from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, hook, next, ORCH, personsChat, run } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

function says(home: Home, session: string, words: string): void {
  const said = hook(home.dir, personsChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
  expect(said.status, said.out).toBe(0);
}

function movesOnPast(home: Home, session: string): Step {
  says(home, session, "Move main on to Build and Test now; the teams keep building their Units.");
  return next(home.dir, personsChat(session), ["--stage", "build-and-test"]);
}

test("past the Unit stages with a stage left: the step that records the merge asks once more", () => {
  const { home, alice } = signedOff();
  const session = "t-later-commit-past";
  movesOnPast(home, session);
  byHand(alice, FIX);
  merges(home, "merge");
  says(home, session, "carry on");
  const step = next(home.dir, personsChat(session));
  expect(asked(step), shown(step)).toEqual(["unit-signoff", MERGED]);
  expect(wordOf(home).done).toBeUndefined();
});

describe("once the work's last stage is done", () => {
  test("the end says the Unit waits for the lead's sign-off, then that the work is finished once it is given", () => {
    const { home, alice } = signedOff();
    const session = "t-later-commit-end";
    const lead = personsChat(session);
    // The stages after Build and Test, listed so the work can run to its end.
    const path = seededStateFile(home.dir);
    const state = readFileSync(path, "utf-8");
    const rest: string[] = [];
    for (let at = nextInScopeStage("ci-pipeline", "feature", state); at !== null; at = nextInScopeStage(at.slug, "feature", state)) rest.push(at.slug);
    writeFileSync(path, state.replace("\n## Current Status",
      `\n### OPERATION PHASE\n${rest.map((slug) => `- [ ] ${slug} \u2014 EXECUTE\n`).join("")}\n## Current Status`));
    let step = movesOnPast(home, session);
    for (let left = 25; left > 0 && step.kind !== "done"; left--) {
      if (step.kind === "run-stage") {
        for (const result of ["awaiting-approval", "approved"]) {
          const reported = run(ORCH, ["report", "--stage", String(step.stage), "--result", result, ...(result === "approved" ? ["--user-input", "Approve"] : [])], home.dir, lead);
          expect(reported.status, reported.out).toBe(0);
        }
      }
      says(home, session, "carry on");
      step = next(home.dir, lead);
    }
    expect([step.kind, step.narration], shown(step)).toEqual(["done", "Still open on main, and landing as they finish: refunds (payments)."]);
    byHand(alice, FIX);
    merges(home, "merge");
    says(home, session, "/aidlc");
    const end = next(home.dir, lead);
    expect([end.kind, end.ask_type ?? null, end.narration], shown(end)).toEqual(["done", null, "refunds waits for your sign-off."]);
    expect(wordOf(home).done).toBeUndefined();
    signs(home);
    const signed = next(home.dir, lead);
    expect([signed.kind, signed.narration], shown(signed)).toEqual(["done", "That is everything on the plan. Your work is finished and written up."]);
  });
});
