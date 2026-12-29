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
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTestProject, resetAidlcEnv, seedBoltDag, seededStateFile } from "../harness/fixtures.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, removeStaged, CG, UNIT, REVIEWER, SESSION, SHIPPED, type Directive, fixture, tool, says, next, writePlan, approvePlan,
  build, reviewReady, planApprovalOff, planApprovedAgain, checkpoint, checkpointApproved, stageDir, work, lookedAtAgain,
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

const LOOK_FIRST = "Before you build it, have the reviewer look at the new plan and tell me what it finds";

type Step = Directive & { gate?: boolean; narration?: string; unit_record_step?: string };
const step = (p: string, args: string[] = []): Step => next(p, args);

const requests = (p: string): string[] => readAuditShardEvents(p)
  .filter((row) => row.event === "REVIEW_REQUESTED").map((row) => row.block);

// The Unit is built and reviewed, then sent back at its checkpoint with a change
// to its code; the plan has a step for it and stands approved.
function sentBack(policy: string, planApproval: "on" | "off" = "on"): string {
  const p = fixture(true, CG, policy);
  seedBoltDag(p, [UNIT]);
  if (planApproval === "off") planApprovalOff(p);
  writePlan(p);
  if (planApproval === "on") approvePlan(p);
  else expect(next(p).plan_approval?.status).toBe("approved");
  build(p, { ticked: true });
  reviewReady(p, 1);
  expect(checkpoint(p, "verify").json?.verified).toBe(true);
  expect(checkpoint(p, "ask").status).toBe(0);
  says(p, "Request changes: add a null check to alpha.");
  const rejected = checkpoint(p, "reject", ["--user-input", "Request Changes", "--reason", "add a null check to alpha."]);
  expect(rejected.status, rejected.out).toBe(0);
  // Records keep whole seconds: what follows comes in a later one than the send-back.
  Bun.sleepSync(1100);
  next(p);
  writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
  const plan = join(stageDir(p), "code-generation-plan.md");
  writeFileSync(plan, readFileSync(plan, "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
  // The plan check as most scopes ship it builds a changed plan with no new question.
  if (policy === SHIPPED) expect(next(p).plan_approval?.status).toBe("approved");
  else planApprovedAgain(p);
  return p;
}

function reviewed(p: string, iteration: number, extra: string[] = [], verdictIs: "READY" | "NOT-READY" = "READY"): void {
  const args = ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", String(iteration)];
  const asked = tool(p, "log", [...args, ...extra]);
  expect(asked.status, asked.out).toBe(0);
  const file = join(p, String(asked.json?.reviewFile));
  mkdirSync(dirname(file), { recursive: true });
  const findings = verdictIs === "READY" ? "No blocking findings." :
    "| ID | Severity | Location | Finding | Required action | Status |\n|---|---|---|---|---|---|\n" +
    "| R-01 | Major | code-generation-plan.md > Steps | The null check has no test. | Add one. | New |";
  writeFileSync(file, `**Verdict:** ${verdictIs}\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n### Findings\n\n${findings}\n`);
  const verdict = tool(p, "log", [...args, "--verdict", verdictIs]);
  expect(verdict.status, verdict.out).toBe(0);
}

// The project, and the id of the person's message that asked for the review.
function planReviewedFirst(
  policy: string, verdict: "READY" | "NOT-READY" = "READY", planApproval: "on" | "off" = "on",
): { p: string; message: string } {
  const p = sentBack(policy, planApproval);
  says(p, LOOK_FIRST);
  const turn = readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const message = auditBlockField(turn?.block ?? "", "Message Id") as string;
  // The agent's own commands in the person's chat, so the request keeps their words.
  process.env.AIDLC_SESSION_OVERRIDE = SESSION;
  try {
    reviewed(p, 1, ["--person-asked", "--message", message], verdict);
  } finally {
    delete process.env.AIDLC_SESSION_OVERRIDE;
  }
  return { p, message };
}

function changeBuilt(p: string): void {
  writeFileSync(join(p, "src", `${UNIT}.ts`), `export const ${UNIT} = 2;\n`);
  build(p, { ticked: true, finished: false });
}

function handsTheBuildOut(d: Step): void {
  expect(d).toMatchObject({ kind: "run-stage", stage: CG, unit: UNIT, gate: false, plan_approval: { status: "approved" } });
  expect(d.unit_record_step).toBeUndefined();
  expect(d.narration).toStartWith(`Generating ${UNIT}'s code for 2 plan steps.`);
}

function owesItsCompletion(p: string): void {
  expect(String(step(p).unit_record_step)).toContain("its completion is not recorded");
}

for (const [policy, label] of [["strict (set by you)", "strict"], [SHIPPED, "as shipped"]] as const) {
  describe(`Guard Policy ${label}: sent back with a change to the code, its plan reviewed first on the person's word`, () => {
    test("next hands the build out", () => {
      handsTheBuildOut(step(planReviewedFirst(policy).p));
    });

    test("the reviewer says NOT-READY: next hands the build out", () => {
      handsTheBuildOut(step(planReviewedFirst(policy, "NOT-READY").p));
    });

    test("in a new chat, a setting changed since: next still hands the build out", () => {
      const { p } = planReviewedFirst(policy);
      const state = seededStateFile(p);
      writeFileSync(state, readFileSync(state, "utf-8").replace("- **Depth**: Standard", "- **Depth**: Comprehensive"));
      says(p, "/aidlc --resume", "01995000-7a11-7000-8000-00000000b4ff");
      handsTheBuildOut(step(p, ["--resume"]));
    });

    test("the built change is reviewed, and the Unit finishes on that review", () => {
      const { p, message } = planReviewedFirst(policy);
      changeBuilt(p);
      // The build ran: it is not handed out as a new one. Under strict its review is what is left; a lowered policy keeps the
      // earlier review through the change.
      const after = step(p);
      if (policy === SHIPPED) expect(after.unit_record_step).toContain("its completion is not recorded");
      else expect(after.narration).toBe(`Picking up ${UNIT}'s code: all 2 steps are done, checking their files.`);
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
  handsTheBuildOut(step(planReviewedFirst(SHIPPED, "READY", "off").p));
});
