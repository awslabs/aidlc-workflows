// covers: subcommand:aidlc-state:checkpoint-checks, subcommand:aidlc-bolt:checkpoint, function:hasBlockingSensorOverrideAuthorization
// covers: audit:CHECKPOINT_VERIFICATION_RECORDED
//
// A team's blocking gate check in solo work built Unit by Unit, stage by stage,
// as an advisory check, with the checks off and under Continue automatically
// (the steps are tests/harness/checkpoint-blocking-checks.ts). Work built stage
// by stage keeps its checks at the stage gate, its skeleton
// checkpoint included, so the person is asked there, as before, and not first at
// the skeleton. An advisory check still failing on a Unit's files is said once
// beside that Unit's checkpoint question, with no stop. With the checks off for
// the work nothing fires. A checkpoint no person answers (Construction autonomy)
// runs no check: the run halts at the late gate, as it always has, and an
// Override is refused there.

import { afterAll, describe, expect, test } from "bun:test";
import { cleanupCheckpointCheckProjects, run } from "../harness/checkpoint-blocking-checks.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupCheckpointCheckProjects);

describe("a team's blocking check in solo work built Unit by Unit", () => {
  test("stage by stage with the skeleton on: the check is met at the stage gate, as before, never at the skeleton's checkpoint", () => {
    const r = run({ move: "Fix findings", stageMajorSkeleton: true });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.rows.some((row) => row.event === "GATE_APPROVED" && field(row.block, "Checkpoint") === "walking-skeleton"))
      .toBe(true);
    expect(r.stops.map((s) => s.where)).toEqual(["late gate code-generation"]);
    expect(r.checkAsked).toBe(1);
    // The skeleton's checkpoint fired no check: the stage gate is the one place.
    const verification = r.rows.find((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED" && field(row.block, "Unit") === "core");
    expect(field(verification!.block, "Blocking Checks")).toBeNull();
  }, SCOPE_RUN_TIMEOUT_MS);

  test("an advisory check still failing on core's summary is said once beside core's checkpoint question, with no stop", () => {
    const findings = new Map<string, string[]>();
    const r = run({ move: "Fix findings", severity: "advisory", findings });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops).toEqual([]);
    expect(r.checkAsked).toBe(0);
    expect(r.approvals("core")).toBe(1);
    expect(r.approvals("extra")).toBe(1);
    expect(findings.get("core")).toHaveLength(1);
    expect(findings.get("core")?.[0]).toMatch(/retention/);
    expect(findings.get("core")?.[0]).toMatch(/code-summary\.md/);
    // extra's summary passes the team's check: its line, if any, is about another check.
    expect((findings.get("extra") ?? []).join(" ")).not.toMatch(/retention/);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("with the checks off for the work, nothing fires and nothing is asked, at the checkpoint or the late gate", () => {
    const r = run({
      move: "Fix findings",
      flags: ["--sensors", "off"],
    });
    expect(r.d).toMatchObject({ kind: "done" });
    expect(r.stops).toEqual([]);
    const fires = r.rows.filter((row) => row.event === "SENSOR_FIRED" && field(row.block, "Sensor ID") === "retention");
    expect(fires.length).toBe(0);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("under Continue automatically no person answers a checkpoint: the run halts at the late gate as it always has, and an Override is refused there", () => {
    const r = run({ move: "Override blocking sensors", autonomy: "Continue automatically" });
    expect(r.stops[0]?.where).toBe("late gate code-generation");
    expect(r.stops.at(-1)?.where).toBe("override refused");
    expect(r.stops.at(-1)?.said).toContain("Construction Autonomy Mode is autonomous");
    expect(r.stops.at(-1)?.said).toContain("set-autonomy --mode gated");
    // No checkpoint ran the check: nobody was there to answer it.
    expect(r.rows.filter((row) => row.event === "SENSOR_FIRED" && field(row.block, "Sensor ID") === "retention" &&
      field(row.block, "Unit") !== null)).toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);
});
