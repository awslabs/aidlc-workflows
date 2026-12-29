// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report, subcommand:aidlc-jump:reopen, subcommand:aidlc-bolt:checkpoint, function:routeCodeGenerationPlanApproval, function:unitGateStatus
//
// A Unit's Code Generation plan was approved, built, reviewed READY and its
// checkpoint verified. The person then reopens that step with
// `/aidlc --stage code-generation --unit alpha` (optionally after a Request
// Changes at the Unit checkpoint). The reopen is a fresh attempt: the plan
// comes back for the person's approval. Nothing in the plan needs changing,
// so `next` must ask the Plan Approval question, not hand the agent a
// `revise` whose only "feedback" is the reopen notice; with an unchanged plan
// that `revise` never clears. A Redo of that step is a fresh attempt too, and
// its plan is asked about the same way.
//
// Everything below drives the real tools: `next` (plan-approval ask and the
// `--stage` reopen print), the human-turn hook, `aidlc-jump.ts reopen` exactly
// as `next` names it, `aidlc-log.ts review` and `aidlc-bolt.ts checkpoint`.
// Only the Unit's build output and its UNIT_COMPLETED receipt are seeded, as
// the neighbouring checkpoint tests do.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cleanupTestProject, resetAidlcEnv } from "../harness/fixtures.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, fixture, says, next, writePlan, checkpoint, planApprovalOff, redo, reopenFromStage, eventTrail,
  builtAndVerified, approveAndFinish, summary,
} from "../harness/unit-reopen.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

describe("a --stage reopen of a Unit's approved Code Generation", () => {
  // The bug: nothing in the plan needs changing, so the reopened attempt's
  // plan comes back as a Plan Approval question.
  test("next asks the Plan Approval question, not a revise with the reopen notice", () => {
    const p = fixture();
    builtAndVerified(p);
    expect(reopenFromStage(p), "the --stage handler prints a reopen").toBeNull();
    const reopenRow = readAuditShardEvents(p).filter((row) => row.event === "GATE_REJECTED").at(-1);
    expect(auditBlockField(reopenRow?.block ?? "", "Reopen")).toBe("jump");
    expect(auditBlockField(reopenRow?.block ?? "", "Gate Scope")).toBe("unit-end");
    // The plan on disk is still the approved one, byte for byte.
    const after = next(p);
    console.log(`[t402] reopen: audit trail\n  ${eventTrail(p).join("\n  ")}`);
    console.log(`[t402] reopen: directive ${summary(after)}`);
    expect(after.plan_approval?.status, JSON.stringify(after.plan_approval)).not.toBe("revise");
    expect(after.kind, JSON.stringify(after).slice(0, 800)).toBe("ask");
    expect(after.ask_type).toBe("plan-approval");
    approveAndFinish(p);
  });

  // The loop itself: an agent that does as `revise` says, with nothing to
  // change, writes the same plan again, and `next` says `revise` again.
  test("an unchanged plan stays available for approval across repeated next calls", () => {
    const p = fixture();
    builtAndVerified(p);
    expect(reopenFromStage(p)).toBeNull();
    const seen: (string | undefined)[] = [];
    for (let round = 0; round < 3; round++) {
      writePlan(p);
      seen.push(next(p).plan_approval?.status);
    }
    console.log(`[t402] loop: plan_approval.status per round ${JSON.stringify(seen)}`);
    expect(seen, "an unchanged plan after a reopen is asked about, never sent back for revision").not.toContain("revise");
  });

  // Control: the person's own Request Changes at the Unit checkpoint. The
  // `--stage` that follows writes no reopen (the step is already open), the
  // plan is sent back with their words, and once it carries their change the
  // question comes back and the Unit finishes. This passes today.
  test("control: after a checkpoint Request Changes, their change in the plan brings the question back", () => {
    const p = fixture();
    builtAndVerified(p);
    expect(checkpoint(p, "ask").status).toBe(0);
    says(p, "Request Changes");
    const rejected = checkpoint(p, "reject", ["--user-input", "Request Changes", "--reason", "Add a null check to alpha."]);
    expect(rejected.status, rejected.out).toBe(0);
    const routed = reopenFromStage(p);
    expect(routed, "after a checkpoint reject the --stage routes the open step").not.toBeNull();
    console.log(`[t402] control: --stage routed ${summary(routed!)}`);
    expect(readAuditShardEvents(p).some((row) => auditBlockField(row.block, "Reopen") !== null)).toBe(false);
    expect(routed!.plan_approval).toEqual({ status: "revise", feedback: "Add a null check to alpha." });
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
    const asked = next(p);
    console.log(`[t402] control: audit trail\n  ${eventTrail(p).join("\n  ")}`);
    expect(asked.kind, JSON.stringify(asked).slice(0, 800)).toBe("ask");
    expect(asked.ask_type).toBe("plan-approval");
    approveAndFinish(p);
  });
});

describe("a Redo of a Unit's built Code Generation", () => {
  // The person asked to do the step again, not for a change: the plan comes
  // back for approval as it stands, as after a jump back, never as a `revise`
  // whose only "feedback" is the redo notice.
  test("next asks the Plan Approval question, and their approval builds it again", () => {
    const p = fixture();
    builtAndVerified(p);
    redo(p);
    const after = next(p);
    console.log(`[t402] redo: directive ${summary(after)}`);
    expect(after.plan_approval?.status, JSON.stringify(after.plan_approval)).not.toBe("revise");
    expect(after.kind, JSON.stringify(after).slice(0, 800)).toBe("ask");
    expect(after.ask_type).toBe("plan-approval");
    approveAndFinish(p);
  });

  test("an unchanged plan written again is never sent back for revision", () => {
    const p = fixture();
    builtAndVerified(p);
    redo(p);
    const seen: (string | undefined)[] = [];
    for (let round = 0; round < 3; round++) {
      writePlan(p);
      seen.push(next(p).plan_approval?.status);
    }
    console.log(`[t402] redo loop: plan_approval.status per round ${JSON.stringify(seen)}`);
    expect(seen, "an unchanged plan after a Redo is asked about, never sent back for revision").not.toContain("revise");
  });

  test("with Plan Approval off the approved plan builds again, with no question", () => {
    const p = fixture();
    builtAndVerified(p);
    planApprovalOff(p);
    redo(p);
    const after = next(p);
    console.log(`[t402] redo, plan approval off: directive ${summary(after)}`);
    expect(after.kind, JSON.stringify(after).slice(0, 800)).toBe("run-stage");
    expect(after.plan_approval?.status, JSON.stringify(after.plan_approval)).toBe("approved");
  });
});
