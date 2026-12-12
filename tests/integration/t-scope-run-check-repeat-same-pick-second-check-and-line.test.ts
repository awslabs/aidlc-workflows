// covers: subcommand:aidlc-state:checkpoint-checks, function:overrodeAtEarlierUnits, function:enforceBlockingGateSensors
//
// #3644, told in t-scope-run-check-repeat-same-pick, with a second check (the
// steps are tests/harness/check-repeat-same-pick.ts): at a later Unit, another check, or a check failing beside the one they
// clarified (the Override would cover it too), reads as before, and two checks
// overridden together after the one ask take the same pick for both. The lines
// the person hears name the Unit by its plain name and leave the check's name
// to the agent ("the <check>"), never a slug or a check id.

import { afterAll, describe, expect, test } from "bun:test";
import { cleanupCheckRepeatProjects, OVERRIDE, quoted, SAME_PICK, walk } from "../harness/check-repeat-same-pick.ts";
import { field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupCheckRepeatProjects);

describe("a later Unit, the same words: the person's earlier pick", () => {
  test("a new check failing at extra beside the one they clarified at core: no shortcut, both get extra's own question", () => {
    const r = walk({
      checks: [{ id: "retention", failOn: ["core", "extra"] }, { id: "rollback", failOn: ["extra"] }],
      first: { offerSwitch: true, pick: OVERRIDE },
      later: "override",
    });
    expect(r.refusals.map((x) => x.unit)).toEqual(["core", "extra"]);
    expect(r.refusals[1].said).toMatch(/Sensors: (retention, rollback|rollback, retention)\./);
    expect(r.refusals[1].said).not.toMatch(/that same pick/);
    // What they overrode at core is still said, for that check alone.
    expect(quoted(r.refusals[1].said)).toEqual(["You overrode the <check> for the core Unit."]);
    expect(r.d).toMatchObject({ kind: "done" });
  }, SCOPE_RUN_TIMEOUT_MS);

  test("both checks failing at both Units, both overridden at core after the one ask: extra takes the same pick for both", () => {
    const r = walk({
      checks: [{ id: "retention", failOn: ["core", "extra"] }, { id: "rollback", failOn: ["core", "extra"] }],
      first: { offerSwitch: true, pick: OVERRIDE },
      later: "same words",
    });
    expect(r.refusals[1].said).toMatch(/a request to switch these checks off again is that same pick/);
    expect(r.refusals[1].said).toContain("(<check>: the retention check");
    expect(r.refusals[1].said).toContain("(<check>: the rollback check");
    expect(r.d).toMatchObject({ kind: "done" });
    const checks = field(r.verified("extra")!.block, "Blocking Checks") ?? "";
    expect(checks).toMatch(/:retention@[0-9a-f]{12}=overridden/);
    expect(checks).toMatch(/:rollback@[0-9a-f]{12}=overridden/);
    expect(r.switched).toBe(false);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("another check failing at extra after the one ask at core: extra's refusal reads as before for it", () => {
    const r = walk({
      checks: [{ id: "retention", failOn: ["core"] }, { id: "rollback", failOn: ["extra"] }],
      first: { offerSwitch: true, pick: OVERRIDE },
      later: "override",
    });
    expect(r.refusals.map((x) => x.unit)).toEqual(["core", "extra"]);
    expect(r.refusals[1].said).not.toMatch(SAME_PICK);
    expect(quoted(r.refusals[1].said)).toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);
});

describe("the earlier-Override line, as a colleague says it", () => {
  test("names the Unit by its plain name and leaves the check's name to the agent, with no slug or check id", () => {
    const r = walk({
      units: ["u1-parser", "u2-report"],
      checks: [{ id: "retention", failOn: ["u1-parser", "u2-report"] }],
      first: { offerSwitch: false, pick: OVERRIDE },
      later: "override",
    });
    const lines = quoted(r.refusals[1].said);
    expect(lines).toEqual(["You overrode the <check> for the parser Unit."]);
    expect(r.refusals[1].said).toContain("(<check>: the retention check, named by what it checks");
    for (const line of lines) {
      expect(line).not.toContain("u1-parser");
      expect(line).not.toContain("retention");
    }
  }, SCOPE_RUN_TIMEOUT_MS);

  test("two checks overridden at core: one line for each, each with its own <check>", () => {
    const r = walk({
      checks: [{ id: "retention", failOn: ["core", "extra"] }, { id: "rollback", failOn: ["core", "extra"] }],
      first: { offerSwitch: false, pick: OVERRIDE },
      later: "override",
    });
    expect(quoted(r.refusals[1].said)).toEqual([
      "You overrode the <check> for the core Unit.",
      "You overrode the <check> for the core Unit.",
    ]);
    expect(r.refusals[1].said).toContain("(<check>: the retention check");
    expect(r.refusals[1].said).toContain("(<check>: the rollback check");
  }, SCOPE_RUN_TIMEOUT_MS);
});
