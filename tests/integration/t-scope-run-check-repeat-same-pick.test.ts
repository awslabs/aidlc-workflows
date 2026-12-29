// covers: subcommand:aidlc-state:checkpoint-checks, function:overrodeAtEarlierUnits, function:enforceBlockingGateSensors
//
// #3644: the person met a team's blocking check at the first Unit, asked to
// switch that one check off, was asked once whether that meant this Unit or
// every check, and picked the Override for that Unit. At a later Unit failing
// the same check, the same words are that same pick: the refusal names the
// answer to record and the retry, and the work's switch is not run. Its
// structure is read from the record, never from the person's words: the first
// Unit's question offered the work's switch and was answered with the
// Override, and the verification that carried that answer overrode this check.
// A plain Override or a Fix reads as before; an Override later undone keeps
// their answer. One check, on both Units; a second check beside it and the
// earlier-Override line are t-scope-run-check-repeat-same-pick-second-check-and-line,
// and the steps of both are tests/harness/check-repeat-same-pick.ts.

import { afterAll, describe, expect, test } from "bun:test";
import {
  cleanupCheckRepeatProjects, FIX, OVERRIDE, SAME_PICK, SWITCH, walk, WORDS,
} from "../harness/check-repeat-same-pick.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupCheckRepeatProjects);

describe("a later Unit, the same words: the person's earlier pick", () => {
  test("the one ask answered with the Override at core: extra's refusal takes the same pick, and the work's switch is not run", () => {
    const r = walk({ checks: [{ id: "retention", failOn: ["core", "extra"] }], first: { offerSwitch: true, pick: OVERRIDE }, later: "same words" });
    expect(r.refusals.map((x) => x.unit)).toEqual(["core", "extra"]);
    expect(r.refusals[0].said).not.toMatch(SAME_PICK);
    expect(r.refusals[1].said).toMatch(SAME_PICK);
    expect(r.refusals[1].said).toContain("--unit extra --details \"Override blocking sensors\"");
    // The answer it names takes their reply itself: no message id for the agent to look up.
    expect(/run `([^`]*log(\.ts)? answer[^`]*)`/.exec(r.refusals[1].said)?.[1]).not.toContain("--message");
    const extraAnswer = r.rows.filter((row) => row.event === "QUESTION_ANSWERED" && field(row.block, "Unit") === "extra").at(-1);
    expect(field(extraAnswer!.block, "Person Reply")).toBe(WORDS);
    expect(field(extraAnswer!.block, "Message Id")).not.toBeNull();
    expect(r.refusals[1].said).toContain("\"Same as for the core Unit: I've overridden the <check> for this one too.\"");
    expect(r.d).toMatchObject({ kind: "done" });
    expect(field(r.verified("extra")!.block, "Blocking Checks")).toMatch(/:retention@[0-9a-f]{12}=overridden$/);
    expect(r.switched).toBe(false);
    expect(r.asked).toBe(2);
    // The one ask was at core only; extra's question is the check's own two choices.
    expect(r.questions.length).toBe(2);
    expect(field(r.questions[0].block, "Options")).toContain(SWITCH);
    expect(field(r.questions[1].block, "Options")).not.toContain(SWITCH);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the Override at core later undone (its file fixed and verified again): extra still takes the same pick", () => {
    const r = walk({ checks: [{ id: "retention", failOn: ["core", "extra"] }], first: { offerSwitch: true, pick: OVERRIDE, undo: true }, later: "same words" });
    expect(field(r.verified("core")!.block, "Blocking Checks")).toMatch(/=passed$/);
    expect(r.refusals[1].said).toMatch(SAME_PICK);
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  for (const [name, first] of [
    ["a plain Override at core (no one ask)", { offerSwitch: false, pick: OVERRIDE }],
    ["the one ask answered with Fix at core", { offerSwitch: true, pick: FIX }],
  ] as const) {
    test(`${name}: extra's refusal reads as before`, () => {
      const r = walk({ checks: [{ id: "retention", failOn: ["core", "extra"] }], first, later: "override" });
      expect(r.refusals[1].said).not.toMatch(SAME_PICK);
      expect(r.d).toMatchObject({ kind: "done" });
    }, SCOPE_RUN_TIMEOUT_MS);
  }
});
