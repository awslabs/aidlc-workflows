// covers: subcommand:aidlc-state:checkpoint-checks, subcommand:aidlc-bolt:checkpoint, function:hasBlockingSensorOverrideAuthorization
// covers: function:blockingSensorOverrideVerify, audit:CHECKPOINT_VERIFICATION_RECORDED, function:overrodeAtEarlierUnits
//
// A team's blocking gate check in solo work built Unit by Unit (classic,
// unit-major with Construction checkpoints), driven with no model
// (tests/harness/scope-run.ts). The check runs at each Unit's checkpoint, on
// that Unit's own files, before the person is asked to approve it: a failing
// Unit is met there, before the next Unit is built on it, and the late stage
// gate the engine approves itself does not check or ask about it again. A Unit
// whose approval carries no checks (approved with the checks off, as under an
// earlier AI-DLC) is checked once at that late gate (the matrix's upgrade cell). Two Units
// failing the same check are each asked, and the second Unit's refusal gives the line saying
// where the person overrode it. One ask that also offers the work's switch (the person named
// one check to switch off) takes either reach: the Override for this Unit, or every check off
// for the work. The check stage by stage, as an advisory check, with the checks
// off and under Continue automatically is
// t-scope-run-checkpoint-blocking-checks-by-setting, and the steps of both are
// tests/harness/checkpoint-blocking-checks.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { cleanupCheckpointCheckProjects, run, SWITCH_OFF } from "../harness/checkpoint-blocking-checks.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupCheckpointCheckProjects);

describe("a team's blocking check in solo work built Unit by Unit", () => {
  test("Fix findings: core's check is met at core's checkpoint, before extra is built, and never at the late gate", () => {
    const r = run({ move: "Fix findings" });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core"]);
    // extra's work had not started when the check stopped core.
    const firstStop = r.rows.findIndex((row) => row.event === "SENSOR_FAILED" && field(row.block, "Sensor ID") === "retention");
    const extraStarted = r.rows.findIndex((row) => row.event === "UNIT_STARTED" && field(row.block, "Unit") === "extra");
    expect(firstStop).toBeGreaterThan(-1);
    expect(extraStarted === -1 || extraStarted > firstStop).toBe(true);
    // Each Unit is approved once, and the check's question is asked once.
    expect(r.approvals("core")).toBe(1);
    expect(r.approvals("extra")).toBe(1);
    expect(r.checkAsked).toBe(1);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("Override at core's checkpoint is recorded with the Unit and not asked again at the late gate", () => {
    const r = run({ move: "Override blocking sensors" });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core"]);
    expect(r.checkAsked).toBe(1);
    expect(r.approvals("core")).toBe(1);
    const verified = r.rows.filter((row) =>
      row.event === "CHECKPOINT_VERIFICATION_RECORDED" && field(row.block, "Unit") === "core" && field(row.block, "Verified") === "true");
    expect(field(verified.at(-1)!.block, "Blocking Checks")).toMatch(/^code-generation:retention@[0-9a-f]{12}=overridden$/);
    expect(field(verified.at(-1)!.block, "Blocking Sensor Override")).toBe("true");
    // The late gate checked nothing of core's.
    const lateFires = r.rows.filter((row) =>
      row.event === "SENSOR_FIRED" && field(row.block, "Sensor ID") === "retention" && field(row.block, "Unit") === null);
    expect(lateFires.length).toBe(0);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("Override at two failing Units: each is asked, and extra's refusal says the person overrode the check at core", () => {
    const r = run({ move: "Override blocking sensors", failOn: ["core", "extra"] });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core", "checkpoint extra"]);
    expect(r.checkAsked).toBe(2);
    expect(r.stops[0].said).not.toContain("You overrode");
    expect(r.stops[1].said).toMatch(/Say to the person, just before the question: \\?"You overrode the <check> for the core Unit\.\\?"/);
    const overridden = (unit: string) => r.rows.filter((row) =>
      row.event === "CHECKPOINT_VERIFICATION_RECORDED" && field(row.block, "Unit") === unit && field(row.block, "Verified") === "true")
      .at(-1);
    expect(field(overridden("core")!.block, "Blocking Checks")).toMatch(/=overridden$/);
    expect(field(overridden("extra")!.block, "Blocking Checks")).toMatch(/=overridden$/);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("Fix at core says nothing of an Override at extra's refusal", () => {
    const r = run({ move: "Fix findings", failOn: ["core", "extra"] });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core", "checkpoint extra"]);
    expect(r.stops.map((s) => s.said).join("\n")).not.toContain("You overrode");
  }, SCOPE_RUN_TIMEOUT_MS);

  test("one ask offering the work's switch beside the Override: picking the Override covers core's findings, asked once", () => {
    const r = run({ move: "Override blocking sensors", offerSwitch: true });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core"]);
    expect(r.checkAsked).toBe(1);
    const verified = r.rows.filter((row) =>
      row.event === "CHECKPOINT_VERIFICATION_RECORDED" && field(row.block, "Unit") === "core" && field(row.block, "Verified") === "true");
    expect(field(verified.at(-1)!.block, "Blocking Sensor Override")).toBe("true");
  }, SCOPE_RUN_TIMEOUT_MS);

  test("one ask offering the work's switch: picking the switch turns every check off for the work, and no later Unit is asked", () => {
    const r = run({ move: SWITCH_OFF, offerSwitch: true, failOn: ["core", "extra"] });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops.map((s) => s.where)).toEqual(["checkpoint core"]);
    expect(r.checkAsked).toBe(1);
    expect(r.approvals("core")).toBe(1);
    expect(r.approvals("extra")).toBe(1);
    // After the switch no check fires again, at extra's checkpoint or the late gate.
    const switched = r.rows.findIndex((row) => row.event === "QUESTION_ANSWERED" && field(row.block, "Details") === SWITCH_OFF);
    expect(switched).toBeGreaterThan(-1);
    expect(r.rows.slice(switched).filter((row) => row.event === "SENSOR_FIRED" && field(row.block, "Sensor ID") === "retention"))
      .toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);
});
