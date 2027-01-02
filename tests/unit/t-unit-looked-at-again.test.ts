// covers: subcommand:aidlc-log:review, function:approvedUnitBuildHasNotStarted
//
// A Unit the person only wants to look at again keeps its build: approved by
// mistake and reopened, its review is recorded and it is approved again with
// nothing built, while the plan is the one its code was built on. The other
// side, the reviews that wait, is t-unit-review-waits-for-ordered-build.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject, resetAidlcEnv, seedBoltDag, seededAuditDir } from "../harness/fixtures.ts";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, removeStaged, CG, UNIT, REVIEWER, fixture, tool, says, next, stageDir, writePlan, approvePlan, build,
  reviewReady, checkpoint, reopenFromStage, eventTrail, summary, SHIPPED, LOOK, work, lookedAtAgain,
  checkpointApproved, planApprovedAgain, lookAfterTheContractMoved, reviewedAndApprovedAsItIs,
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

describe("a Unit approved by mistake and looked at again", () => {
  for (const plan of ["on", "off"] as const) {
    for (const asked of ["the Unit", "the stage"] as const) {
      test(`Plan Approval ${plan}, ${asked} reopened: its kept build is reviewed and approved, and nothing is built again`, () => {
        const { p, before } = lookedAtAgain(plan, asked);
        if (plan === "on") planApprovedAgain(p);
        else expect(next(p).plan_approval?.status).toBe("approved");
        reviewedAndApprovedAsItIs(p, before);
        expect(next(p).stage).toBe("build-and-test");
      });
    }
  }

  for (const plan of ["on", "off"] as const) {
    for (const asked of ["the Unit", "the stage"] as const) {
      test(`the shipped Guard Policy, Plan Approval ${plan}, ${asked} reopened: its kept build is reviewed and approved as it is`, () => {
        const { p, before } = lookedAtAgain(plan, asked, [UNIT], SHIPPED);
        if (plan === "on") planApprovedAgain(p);
        else expect(next(p).plan_approval?.status).toBe("approved");
        reviewedAndApprovedAsItIs(p, before);
      });
    }
  }

  test("the shipped Guard Policy, built on a plan that changed with no new question, its review never finished, then the stage started over: reviewed and approved as it is", () => {
    const p = fixture(true, CG, SHIPPED);
    seedBoltDag(p, [UNIT]);
    writePlan(p);
    approvePlan(p);
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
    expect(next(p).plan_approval?.status).toBe("approved");
    build(p, { ticked: true, finished: false });
    const asked = tool(p, "log", ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", "1"]);
    expect(asked.status, asked.out).toBe(0);
    const before = work(p);
    Bun.sleepSync(1100);
    const jumped = tool(p, "jump", ["execute", "--target", CG, "--direction", "redo", "--scope", "classic"]);
    expect(jumped.status, jumped.out).toBe(0);
    planApprovedAgain(p);
    reviewedAndApprovedAsItIs(p, before);
  });

  for (const policy of [SHIPPED, "relaxed (set by you)"]) {
    for (const change of ["asked for at its checkpoint", "made after its approval"] as const) {
      test(`Guard Policy ${policy.split(" ")[0]}, built on a plan with a change ${change}, then reopened: reviewed and approved as it is`, () => {
        const p = fixture(true, CG, policy);
        seedBoltDag(p, [UNIT]);
        writePlan(p);
        approvePlan(p);
        if (change === "asked for at its checkpoint") {
          build(p, { ticked: true });
          reviewReady(p, 1);
          expect(checkpoint(p, "verify").json?.verified).toBe(true);
          expect(checkpoint(p, "ask").status).toBe(0);
          says(p, "Request changes: add a null check to alpha");
          const rejected = checkpoint(p, "reject", ["--user-input", "Request Changes", "--reason", "Add a null check to alpha."]);
          expect(rejected.status, rejected.out).toBe(0);
          expect(next(p).plan_approval?.status).toBe("revise");
        }
        writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
        const routed = next(p);
        console.log(`[t402] ${policy}, ${change}: ${summary(routed)}`);
        expect(routed.plan_approval?.status).toBe("approved");
        build(p, { ticked: true });
        reviewReady(p, 1);
        checkpointApproved(p);
        const before = work(p);
        Bun.sleepSync(1100);
        says(p, LOOK);
        expect(reopenFromStage(p)).toBeNull();
        planApprovedAgain(p);
        console.log(`[t402] ${policy}, ${change}: audit trail\n  ${eventTrail(p).join("\n  ")}`);
        reviewedAndApprovedAsItIs(p, before);
      });
    }
  }

  test("two Units, the built one reopened while the other is still to build: it is reviewed and approved as it is", () => {
    const { p, before } = lookedAtAgain("on", "the Unit", [UNIT, "beta"]);
    planApprovedAgain(p);
    reviewedAndApprovedAsItIs(p, before);
    expect(next(p)).toMatchObject({ stage: CG, unit: "beta" });
  });

  test("built and never reviewed or finished, then the stage started over on the same plan: it is reviewed and approved as it is", () => {
    const p = fixture(true);
    seedBoltDag(p, [UNIT]);
    writePlan(p);
    approvePlan(p);
    build(p, { ticked: true, finished: false });
    const before = work(p);
    // As in lookedAtAgain: the reopen comes in a later second.
    Bun.sleepSync(1100);
    const jumped = tool(p, "jump", ["execute", "--target", CG, "--direction", "redo", "--scope", "classic"]);
    expect(jumped.status, jumped.out).toBe(0);
    expect(readAuditShardEvents(p).some((row) => ["UNIT_COMPLETED", "REVIEW_REQUESTED", "REVIEW_COMPLETED"].includes(row.event))).toBe(false);
    planApprovedAgain(p);
    reviewedAndApprovedAsItIs(p, before);
  });

  // With a document edited since its last review, the approvals on record say which plan the Unit was built on. A release
  // before 2.7.0 recorded none; 2.7.0 and 2.8.0 recorded one with an older form of fingerprint, which cannot be compared.
  for (const [record, older, rows] of [
    ["the approval on record", (block: string) => block, 0],
    ["an older release's record with no approval", (block: string) => block.includes("**Event**: PLAN_APPROVAL_RECORDED") ? null : block, 1],
    ["an older release's record of the approval with an older form of fingerprint", (block: string) => block.includes("**Event**: PLAN_APPROVAL_RECORDED")
      ? block.replace(/^(\*\*Approval Fingerprint\*\*: sha256:)v3:/m, "$1") : block, 1],
  ] as const) {
    test(`its summary edited since the review, ${record}: the built Unit is reviewed as it is`, () => {
      const { p, before } = lookedAtAgain("on", "the Unit");
      const dir = seededAuditDir(p);
      let changed = 0;
      for (const name of readdirSync(dir).filter((file) => file.endsWith(".md"))) {
        const blocks = readFileSync(join(dir, name), "utf-8").split("\n---\n");
        const old = blocks.map(older);
        changed += old.filter((block, index) => block !== blocks[index]).length;
        writeFileSync(join(dir, name), old.filter((block) => block !== null).join("\n---\n"));
      }
      expect(changed).toBe(rows);
      const written = join(stageDir(p), "code-summary.md");
      writeFileSync(written, `${readFileSync(written, "utf-8")}\nA note of the person's own.\n`);
      planApprovedAgain(p);
      reviewedAndApprovedAsItIs(p, before);
    });
  }

  // A testing rule or setting that moved renders the plan's Testing Contract again; the plan's own words are as approved.
  for (const policy of [SHIPPED, "strict (set by you)"]) {
    for (const moved of ["the test strategy", "a testing rule"] as const) {
      test(`Guard Policy ${policy.split(" ")[0]}, ${moved} changed since the build: the built Unit is reviewed and approved as it is`, () => {
        const { p, code } = lookAfterTheContractMoved(policy, moved, "nothing");
        reviewedAndApprovedAsItIs(p, work(p));
        expect(work(p)[0]).toBe(code);
      });
    }
  }
});
