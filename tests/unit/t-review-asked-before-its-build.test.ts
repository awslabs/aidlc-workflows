// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-log:review, function:unitReceiptOnlyStep, function:approvedUnitBuildHasNotStarted
//
// A built Unit is sent back with a change to its code, and the person has the
// new plan reviewed before the change is built. That review is not the review of
// the build: `next` still hands the build out, the built change is reviewed, and
// the Unit finishes on that review. A Unit whose build ran, one only looked at
// again, and a first build taken up on another machine still get their
// completion step.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject, resetAidlcEnv, seedBoltDag } from "../harness/fixtures.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, removeStaged, CG, UNIT, SHIPPED, STRICT, LOOK_FIRST, fixture, tool, says, writePlan, approvePlan, build, reviewReady,
  planApprovedAgain, checkpointApproved, work, lookedAtAgain, editState, sentBack, planReviewedFirst, changeBuilt, reviewed,
  hookBefore, hookBeforeCall, personAsksForIt, inTheirChat, reviewAsked, verdictGiven, developerSent, keepsItsTicks,
  TESTS_AND_STATUS, buildStarted, planFile,
  handsTheBuildOut, owesItsCompletion, requests, step,
} from "../harness/unit-reopen.ts";

// The stage's checks run once before its review or gate; the fixture's documents
// are not written for them and they are not the subject here, so they stay off.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});
afterAll(removeStaged);

for (const [policy, label] of [[STRICT, "strict"], [SHIPPED, "as shipped"]] as const) {
  describe(`Guard Policy ${label}: sent back with a change to the code, its plan reviewed first on the person's word`, () => {
    test("next hands the build out", () => {
      handsTheBuildOut(step(planReviewedFirst(policy)));
    });

    test("the reviewer says NOT-READY: next hands the build out", () => {
      handsTheBuildOut(step(planReviewedFirst(policy, { verdict: "NOT-READY" })));
    });

    test("in a new chat, a setting changed since: next still hands the build out", () => {
      const p = planReviewedFirst(policy);
      editState(p, "- **Depth**: Standard", "- **Depth**: Comprehensive");
      says(p, "/aidlc --resume", "01995000-7a11-7000-8000-00000000b4ff");
      handsTheBuildOut(step(p, ["--resume"]));
    });

    // Under relaxed and off: row 22 of t-built-change-reviewed-after-look.test.ts.
    if (policy === STRICT) test("the reviewer runs the tests before the build and prints their exit status: next still hands the build out", () => {
      const p = sentBack(policy);
      const asked = personAsksForIt(p);
      const file = inTheirChat(() => reviewAsked(p, 1, asked));
      hookBefore(p, TESTS_AND_STATUS);
      verdictGiven(p, 1, file);
      handsTheBuildOut(step(p));
    });

    for (const [act, starts] of [
      ["the developer is sent", developerSent],
      ["a file of the project is written", (p: string) =>
        hookBeforeCall(p, "Write", { file_path: join(p, "src", `${UNIT}.ts`), content: `export const ${UNIT} = 2;\n` })],
    ] as const) {
      test(`that review still waits and ${act}: the build starts`, () => {
        const p = sentBack(policy);
        const asked = personAsksForIt(p);
        inTheirChat(() => reviewAsked(p, 1, asked));
        expect(keepsItsTicks(p)).toBe(true);
        starts(p);
        expect(keepsItsTicks(p)).toBe(false);
      });
    }

    test("that review has its verdict and a line the hook cannot read is run: the build starts", () => {
      const p = planReviewedFirst(policy);
      expect(keepsItsTicks(p)).toBe(true);
      hookBefore(p, TESTS_AND_STATUS);
      expect(keepsItsTicks(p)).toBe(false);
      // That start makes the review stale under strict, so the change is still built.
      if (policy === STRICT) handsTheBuildOut(step(p));
    });

    // Under relaxed and off what is there is reviewed as it is: row 7 of t-built-change-reviewed-after-look.test.ts.
    if (policy === STRICT) test("the build stopped half way: it is taken up where it stopped, then reviewed once", () => {
      const p = planReviewedFirst(policy);
      handsTheBuildOut(step(p));
      buildStarted(p);
      writeFileSync(join(p, "src", `${UNIT}.ts`), `export const ${UNIT} = 2; // no null check yet\n`);
      writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replace("- [ ] Step", "- [x] Step"));
      const { kind, unit, gate, narration, unit_record_step } = step(p);
      expect({ kind, unit, gate, unit_record_step }).toEqual({ kind: "run-stage", unit: UNIT, gate: false, unit_record_step: undefined });
      expect(narration).toStartWith(`Picking up ${UNIT}'s code at step 2 of 2`);
      changeBuilt(p);
      reviewed(p, 2);
      owesItsCompletion(p);
      expect(requests(p)).toHaveLength(3);
    });

    // Under relaxed and off: t-built-change-reviewed-after-look.test.ts.
    if (policy === STRICT) test("the built change is reviewed, and the Unit finishes on that review", () => {
      const p = planReviewedFirst(policy);
      const message = auditBlockField(readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN").at(-1)?.block ?? "", "Message Id");
      changeBuilt(p);
      // The build ran: it is not handed out as a new one. It made the earlier review stale, and its own review is what is left.
      expect(step(p).narration).toBe(`Picking up ${UNIT}'s code: all 2 steps are done, checking their files.`);
      reviewed(p, 2);
      owesItsCompletion(p);
      for (const action of ["start", "complete"]) {
        const recorded = tool(p, "state", ["unit", action, "--stage", CG, "--unit", UNIT]);
        expect(recorded.status, recorded.out).toBe(0);
      }
      checkpointApproved(p);
      // The person's review stays on record with their words; the one recovery pass is the build's.
      const [early, built] = requests(p).slice(-2);
      expect(auditBlockField(early, "Person Reply")).toBe(LOOK_FIRST);
      expect(auditBlockField(early, "Message Id")).toBe(message);
      expect(auditBlockField(early, "Recovery")).toBeNull();
      expect(auditBlockField(built, "Person Asked")).toBeNull();
      expect(auditBlockField(built, "Recovery")).toBe("stale-receipt");
    });

    // With reviews off `next` asks whether the build ran, never for a review.
    test("with reviews switched off, as ever: the review they ask for runs, then the build, and no review of it is named", () => {
      const p = sentBack(policy);
      editState(p, "## Runtime State\n", "## Runtime State\n- **Review Override**: none\n");
      const asked = personAsksForIt(p);
      verdictGiven(p, 1, inTheirChat(() => reviewAsked(p, 1, asked)));
      handsTheBuildOut(step(p));
      changeBuilt(p);
      owesItsCompletion(p);
      expect(requests(p)).toHaveLength(2);
    });

    test("the change built first, then reviewed: next names the completion", () => {
      const p = sentBack(policy);
      changeBuilt(p);
      reviewReady(p, 1);
      owesItsCompletion(p);
    });

    test("a Unit only looked at again, then reviewed: next names the completion", () => {
      const { p, before } = lookedAtAgain("on", "the Unit", [UNIT], policy);
      planApprovedAgain(p);
      reviewReady(p, 1);
      owesItsCompletion(p);
      expect(work(p)).toEqual(before);
    });

    test("a first build, reviewed, then taken up on another machine: next names the completion", () => {
      const p = fixture(true, CG, policy);
      seedBoltDag(p, [UNIT]);
      writePlan(p);
      approvePlan(p);
      build(p, { ticked: true, finished: false });
      reviewReady(p, 1);
      // Where a build started is kept beside the approval on the machine that built it, not in the record.
      const kept = readdirSync(p, { recursive: true, encoding: "utf-8" })
        .filter((name) => /[\\/]plan-approval[\\/]receipt-[0-9a-f]+\.json$/.test(name));
      expect(kept.length).toBeGreaterThan(0);
      for (const name of kept) unlinkSync(join(p, name));
      owesItsCompletion(p);
    });
  });
}

test("Plan Approval off: next hands the build out", () => {
  handsTheBuildOut(step(planReviewedFirst(SHIPPED, { planApproval: "off" })));
});
