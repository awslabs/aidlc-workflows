// covers: subcommand:aidlc-orchestrate:next, function:switchAnswersOpenCheck, audit:QUESTION_ANSWERED, audit:CEREMONY_SET
//
// #3644, told in t-scope-run-sensors-off-answers-check (the steps are
// tests/harness/sensors-off-answers-check.ts): switching the checks off is the
// person's answer to the check's question under each Guard Policy. Where the
// open question is not the check's (a question logged after it), the step reads
// as it always has, and no answer lands on either question; an agent that runs
// the switch again finds nothing left to answer; a setter that refuses leaves
// the question open.

import { afterAll, describe, expect, test } from "bun:test";
import { cleanupSensorsOffProjects, sensorsLines, walk } from "../harness/sensors-off-answers-check.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupSensorsOffProjects);

describe("switching the checks off answers the check's open question", () => {
  for (const policy of ["strict", "relaxed", "off"]) {
    test(`under Guard Policy ${policy}: the same answer, the same next step`, () => {
      const r = walk({ flags: ["--guard-policy", policy] });
      expect(r.first.ranNext).toBe(true);
      expect(r.answers.length).toBe(1);
      expect(sensorsLines(r.first.outputs)).toBe(1);
      expect(r.d).toMatchObject({ kind: "done" });
    }, SCOPE_RUN_TIMEOUT_MS);
  }

  test("another question logged after the check's: the step reads as it always has, and no answer lands on either", () => {
    const r = walk({
      beforeAnswer: (agent, stop) => {
        agent.must("log", "decision", "--stage", stop.slug, ...(stop.unit ? ["--unit", stop.unit] : []),
          "--decision", "Keep the summary's format?", "--options", "Yes,No");
      },
      finish: false,
    });
    expect(r.first.message).not.toContain("log answer");
    expect(r.first.message).toMatch(/stop\.?$/);
    expect(r.answers.length).toBe(0);
    expect(r.rows.filter((row) => row.event === "QUESTION_ANSWERED" && field(row.block, "Stage") === "code-generation"))
      .toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the switch run again instead of next: nothing left to answer, no second answer, the setter says it is already off", () => {
    const r = walk({ again: true });
    expect(r.second?.message).not.toContain("log answer");
    expect(r.second?.outputs.join("\n")).toMatch(/already off/);
    expect(r.answers.length).toBe(1);
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  test("a setter that refuses (a message that is not theirs) leaves the question open and records nothing", () => {
    const r = walk({ setterMessage: "deadbeef", finish: false });
    expect(r.first.ranNext).toBe(false);
    expect(r.answers.length).toBe(0);
    expect(r.rows.filter((row) => row.event === "CEREMONY_SET" && field(row.block, "Key") === "sensors")).toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);
});
