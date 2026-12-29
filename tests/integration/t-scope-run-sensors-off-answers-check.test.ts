// covers: subcommand:aidlc-orchestrate:next, function:switchAnswersOpenCheck, audit:QUESTION_ANSWERED, audit:CEREMONY_SET
//
// #3644: the person answers a team's blocking check's question by switching the
// checks off for the piece of work. The switch is their answer: the step the
// agent gets from `next --sensors off` turns the checks off, records that
// answer on the check's question with their words, and goes on to the next
// step in the same turn, with the "Sensors changed" line said once. Driven with
// no model (tests/harness/scope-run.ts), in solo work built Unit by Unit
// (classic): at a Unit's checkpoint (the question under the stage whose file
// failed, which need not be Current Stage) and at the stage gate after the last
// Unit. The same answer under each Guard Policy, and the cases where no new
// answer is recorded, are t-scope-run-sensors-off-answers-check-each-policy-and-no-answer,
// and the steps of both are tests/harness/sensors-off-answers-check.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { blockingSensorPicks, hasBlockingSensorOverrideAuthorization } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupSensorsOffProjects, SKIPPED, sensorsLines, SWITCH, walk, WORDS,
} from "../harness/sensors-off-answers-check.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupSensorsOffProjects);

describe("switching the checks off answers the check's open question", () => {
  test("at a Unit's checkpoint: the answer is recorded with their words, the work goes on in the same turn, the line once", () => {
    const r = walk({});
    expect(r.stop).toEqual({ slug: "code-generation", unit: "core" });
    expect(r.first.message).toContain(`--stage code-generation --unit core --details "${SWITCH}"`);
    expect(r.first.ranNext).toBe(true);
    expect(r.answers.length).toBe(1);
    expect(field(r.answers[0].block, "Unit")).toBe("core");
    expect(field(r.answers[0].block, "Message Id")).toBe(r.id);
    expect(field(r.answers[0].block, "Person Reply")).toBe(WORDS);
    expect(sensorsLines(r.first.outputs)).toBe(1);
    expect(r.d).toMatchObject({ kind: "done" });
    // Nothing reads the switch as a pick: no Override and no Fix floor follow from it.
    const picks = blockingSensorPicks(r.rows, "code-generation");
    expect([...picks.keys()].some((row) => field(row.block, "Details") === SWITCH)).toBe(false);
    expect(hasBlockingSensorOverrideAuthorization(r.proj, "code-generation", "core")).toBe(false);
    // The check was asked once in the walk, and nothing fired after the switch.
    expect(r.checkQuestion.length).toBe(1);
    const switched = r.rows.indexOf(r.answers[0]);
    expect(r.rows.slice(switched).filter((row) => row.event === "SENSOR_FIRED" && field(row.block, "Sensor ID") === "retention"))
      .toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("at the stage gate after the last Unit: the answer is recorded with no Unit and the gate goes on", () => {
    const r = walk({ late: true });
    expect(r.stop).toEqual({ slug: "code-generation", unit: null });
    expect(r.first.message).toContain(`--stage code-generation --details "${SWITCH}"`);
    expect(r.first.message).not.toContain("--unit");
    expect(r.first.ranNext).toBe(true);
    expect(r.answers.length).toBe(1);
    expect(field(r.answers[0].block, "Unit")).toBeNull();
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the question under the checkpoint's first stage, not Current Stage: the answer lands on that stage's question", () => {
    const r = walk({
      stage: "functional-design",
      file: "functional-spec.md",
      skipped: SKIPPED.filter((slug) => slug !== "functional-design"),
    });
    expect(r.stop).toEqual({ slug: "functional-design", unit: "core" });
    expect(r.first.message).toContain(`--stage functional-design --unit core --details "${SWITCH}"`);
    expect(r.first.ranNext).toBe(true);
    expect(r.answers.length).toBe(1);
    expect(field(r.answers[0].block, "Stage")).toBe("functional-design");
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  // A Unit walk with a design stage before Code Generation (as classic runs it): the Unit's
  // later stages are started per Unit, with no stage start of their own on the record.
  const WITH_DESIGN = SKIPPED.filter((slug) => slug !== "functional-design");

  test("a Unit walk with a design stage first, the check failing on Code Generation: the answer lands on that question", () => {
    const r = walk({ skipped: WITH_DESIGN });
    expect(r.stop).toEqual({ slug: "code-generation", unit: "core" });
    expect(r.first.message).toContain(`--stage code-generation --unit core --details "${SWITCH}"`);
    expect(r.first.ranNext).toBe(true);
    expect(r.answers.length).toBe(1);
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the stage gate after the last Unit of a walk with a design stage first: the answer is recorded and the gate goes on", () => {
    const r = walk({ late: true, skipped: WITH_DESIGN });
    expect(r.stop).toEqual({ slug: "code-generation", unit: null });
    expect(r.first.message).toContain(`--stage code-generation --details "${SWITCH}"`);
    expect(r.first.ranNext).toBe(true);
    expect(r.answers.length).toBe(1);
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);
});
