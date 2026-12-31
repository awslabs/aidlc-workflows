// covers: function:recordPlanApprovalAnswer, function:notePlanApprovalAskReply, subcommand:aidlc-log:answer
//
// An approval is of the plan as it stood when the person last wrote. At the open
// code plan question a person answered "yes, fix them" (the review points left open); the agent
// fixed them, changed the plan, and recorded Approve Plan behind those words, and
// the build began on a plan they had not seen.
//
// These cases drive the real `next`, the real human-turn hook and the real
// `log answer`:
//
//   - a plan (or its test instructions) changed after the person's last message
//     is not approved by that message: `next` shows the changed plan once, and
//     their answer to it is recorded;
//   - nobody is asked twice who edited the plan and then said so, who answered
//     after the change, or whose plan did not change.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { planApprovalRuntimeFile, stateDigest, writeActiveDirectiveMarker } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { PLAN_APPROVAL_CHOICES, publishPlanApprovalAsk } from "../../dist/claude/.claude/tools/aidlc-plan-approval-ask.ts";
import { evaluateCodeGenerationApproval } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { cleanupTestProject, cleanupWorktreeFixture, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  answer,
  askFor,
  auditText,
  BUN,
  created,
  DISPATCHER,
  groupedProject,
  next,
  ORCHESTRATE,
  OTHER_SESSION,
  project,
  reply,
  SESSION,
  STATE,
  stageDir,
  swarmState,
  worktreeFixtures,
  writePlan,
} from "../harness/plan-approval-ask.ts";

setDefaultTimeout(120_000);

afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  while (worktreeFixtures.length > 0) cleanupWorktreeFixture(worktreeFixtures.pop());
});

const APPROVED = "**Event**: PLAN_APPROVAL_RECORDED";
const EXTRA_STEP = "- [ ] Step 2: a test for an empty title\n";
const approvals = (proj: string): number => auditText(proj).split(APPROVED).length - 1;
const planFile = (proj: string, unit: string | null = null): string => join(stageDir(proj, unit), "code-generation-plan.md");
const instructionsFile = (proj: string, unit: string | null = null): string =>
  join(stageDir(proj, unit), "unit-test-instructions.md");
const addTo = (path: string, line: string): void => writeFileSync(path, `${readFileSync(path, "utf-8")}\n${line}\n`, "utf-8");

// What the agent reads when their words are not for the plan as it stands.
const notTaken = (
  target: string,
  step = "Run next and follow the step it returns.",
  since = "changed after the person's last reply",
): string =>
  `AIDLC Plan Approval: the plan or its test instructions ${since}. ` +
  `Nothing was approved for ${target}. ${step}`;
const shownAgain = (proj: string): number => auditText(proj).split("**Event**: QUESTION_SHOWN").length - 1;

// The engine's own record of the open question, by its file name.
const askRecordName = (proj: string): string =>
  readdirSync(dirname(planApprovalRuntimeFile(proj, "ask"))).find((name) => /^ask-[0-9a-f]{24}\.json$/.test(name)) as string;

// Their words behind the change approve nothing; the question comes back once,
// with the plan as it now stands, and their answer to it builds.
function askedOnceMore(proj: string): void {
  const taken = answer(proj, "Approve Plan");
  expect(approvals(proj), taken.message).toBe(0);
  expect(taken.message).not.toContain('Recorded "Approve Plan"');
  expect(evaluateCodeGenerationApproval(proj, { unit: null }).ok).toBe(false);
  const asked = next(proj);
  expect(asked.ask_type, JSON.stringify(asked)).toBe("plan-approval");
  expect(asked.question).toBe("Approve the code plan?");
  expect(asked.plan_approval.editing).toBe(false);
  // Shown again, it waits for them.
  expect(answer(proj, "Approve Plan").message).toContain("has not replied to the plan question since it was shown");
  reply(proj, "yes, that one");
  const recorded = answer(proj, "Approve Plan");
  expect(recorded.code, recorded.message).toBe(0);
  expect(approvals(proj)).toBe(1);
  expect(auditText(proj)).toContain("**Person Reply**: yes, that one");
  expect(next(proj).plan_approval).toEqual({ status: "approved" });
}

describe("the plan changed after the person's last message", () => {
  test.each(["strict", "relaxed", "off"] as const)(
    "\"yes, fix them\", then the agent changes the plan: it is shown and asked once (Guard Policy %s)", (policy) => {
      const proj = project(policy);
      askFor(proj);
      reply(proj, "yes, fix them");
      writePlan(proj, EXTRA_STEP);
      askedOnceMore(proj);
    });

  test("only the test instructions changed: they are part of what is approved", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "yes, fix them");
    addTo(instructionsFile(proj), "Run `bun test src/empty.test.ts`.");
    askedOnceMore(proj);
  });

  test("they said done after editing, then the agent changes the plan: the changed plan is asked about, not their edit again", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "I'll edit the files");
    expect(answer(proj, "I'll edit the files").code).toBe(0);
    expect(next(proj).plan_approval.editing).toBe(true);
    writePlan(proj, "- [ ] Step 2: handle unicode\n");
    reply(proj, "done");
    writePlan(proj, EXTRA_STEP);
    askedOnceMore(proj);
  });

  test("Request Changes recorded, then \"actually, approve it\", then a change: that yes is not for the changed plan", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "2");
    expect(answer(proj, "Request Changes").code).toBe(0);
    reply(proj, "actually, approve it");
    writePlan(proj, EXTRA_STEP);
    const taken = answer(proj, "Approve Plan");
    expect(taken.code, taken.message).toBe(0);
    expect(taken.recorded).toBe("nothing");
    expect(taken.message).toBe(notTaken("this piece of work"));
    askedOnceMore(proj);
  });

  // The same once `next` has handed the plan back and no question is open: a plan
  // revised for their change is not the one they mean by "as it was".
  test("Request Changes carried out by next, the plan revised, then \"actually, approve it\": the revised plan is shown first", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "2");
    expect(answer(proj, "Request Changes").code).toBe(0);
    expect(next(proj).plan_approval.status).toBe("revise");
    writePlan(proj, EXTRA_STEP);
    reply(proj, "actually, approve it as it was");
    const taken = answer(proj, "Approve Plan");
    expect(taken.code, taken.message).toBe(0);
    expect(taken.recorded).toBe("nothing");
    expect(taken.message).toBe(notTaken("this piece of work", undefined, "changed since the question was shown"));
    askedOnceMore(proj);
  });

  // The stop's own command, for a reply whose change leaves no answer to record.
  test("a change made first and the stop recorded on its own: parked, and the changed plan is asked about at the resume", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "approve, but add a test for an empty title, and let's stop there for today");
    writePlan(proj, EXTRA_STEP);
    const parked = spawnSync(BUN, [ORCHESTRATE, "park", "--person-asked", "--project-dir", proj], { encoding: "utf-8" });
    expect(parked.status, `${parked.stdout}${parked.stderr}`).toBe(0);
    expect(approvals(proj)).toBe(0);
    expect(next(proj).kind).toBe("parked");
    const unpark = spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" });
    expect(unpark.status, unpark.stderr).toBe(0);
    askedOnceMore(proj);
  });

  // The agent's one line: `log answer ... && next`. Nothing refuses it, so the
  // changed plan is on screen in one go, and nothing says an approval is recorded.
  test("the answer behind the change is no failed call, and says what comes next", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "approve, but add a test for an empty title");
    writePlan(proj, EXTRA_STEP);
    const taken = answer(proj, "Approve Plan");
    expect(taken.code, taken.message).toBe(0);
    expect(taken.recorded).toBe("nothing");
    expect(taken.message).toBe(notTaken("this piece of work"));
    // Said twice, it is the same answer.
    expect(answer(proj, "Approve Plan").message).toBe(taken.message);
    expect(approvals(proj)).toBe(0);
    expect(auditText(proj)).not.toContain("**Event**: ERROR_LOGGED");
    // Asked once: a second and a third next show the question already shown.
    expect(next(proj).ask_type).toBe("plan-approval");
    const shown = shownAgain(proj);
    expect(shown).toBe(1);
    expect(next(proj).ask_type).toBe("plan-approval");
    expect(next(proj).ask_type).toBe("plan-approval");
    expect(shownAgain(proj)).toBe(shown);
  });

  // The agent may tell them of the change in its own words and end the turn
  // with no next: their reply to that is after the change, so it is taken, and
  // nobody goes round, in edit mode as elsewhere.
  test.each([false, true])("with no next after it, their next reply ends it (they had edited the files: %s)", (editing) => {
    const proj = project();
    askFor(proj);
    if (editing) {
      reply(proj, "I'll edit the files");
      expect(answer(proj, "I'll edit the files").code).toBe(0);
      writePlan(proj, "- [ ] Step 2: handle unicode\n");
    }
    reply(proj, editing ? "done" : "yes, fix them");
    writePlan(proj, EXTRA_STEP);
    expect(answer(proj, "Approve Plan").recorded).toBe("nothing");
    reply(proj, "good, approve it");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(approvals(proj)).toBe(1);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // The setting is theirs and is written; with it the next step asks nothing,
  // so the answer names the step next returns and promises no question.
  test("the same reply turns plan approval off: the setting stands, and next builds without asking", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "approve, add a test for an empty title, and turn plan approval off from here");
    writePlan(proj, EXTRA_STEP);
    const taken = answer(proj, "Approve Plan", ["--plan-approval", "off"]);
    expect(taken.code, taken.message).toBe(0);
    expect(taken.message).toContain(notTaken("this piece of work"));
    expect(approvals(proj)).toBe(0);
    const build = next(proj);
    expect(build.kind, JSON.stringify(build)).toBe("run-stage");
    expect(build.plan_approval.skipped).toBe(true);
  });

  // Nothing says "the plan is approved" where it is not, the stop lost beside it included.
  test("the stop they asked for cannot be recorded either: the agent tells them the plan waits, and starts nothing", () => {
    const proj = project();
    const file = seededStateFile(proj);
    writeFileSync(file, readFileSync(file, "utf-8").replace(/^## Runtime State\n/m, ""), "utf-8");
    askFor(proj);
    reply(proj, "approve, but add a test for an empty title, and let's stop there for today");
    writePlan(proj, EXTRA_STEP);
    const taken = answer(proj, "Approve Plan", ["--park"]);
    expect(taken.code, taken.message).toBe(0);
    expect(taken.recorded).toBe("nothing");
    expect(taken.message).toMatch(/^Nothing was approved, but the stop they asked for could not be recorded \(/);
    expect(taken.message).toEndWith("Tell them in one line that the plan waits for their approval and that nothing more " +
      "runs until they say to go on. Do not run next or start any work until they do.");
    expect(approvals(proj)).toBe(0);
  });

  test("one of two plans changed: the other's approval is recorded, and only the changed one is asked about", () => {
    const { pd } = groupedProject();
    reply(pd, "approve all");
    addTo(instructionsFile(pd, "beta"), "Run the empty list test.");
    const taken = answer(pd, "Approve all");
    expect(taken.message).toBe(`Recorded "Approve Plan" for alpha. ${notTaken("beta")}`);
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok, taken.message).toBe(true);
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok, taken.message).toBe(false);
    const asked = swarmState(pd);
    expect(asked.ask_type, JSON.stringify(asked)).toBe("plan-approval");
    expect((asked.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["beta"]);
  });

  test("Request Changes recorded for both plans, then \"actually, approve both\", then one changes: the other is corrected, and only that one is asked about", () => {
    const { pd } = groupedProject();
    reply(pd, "both: use a Map");
    for (const unit of ["alpha", "beta"]) {
      expect(answer(pd, "Request Changes: use a Map", ["--units", unit]).message).toContain('Recorded "Request Changes"');
    }
    reply(pd, "actually, approve both as they are");
    addTo(instructionsFile(pd, "beta"), "Run the empty list test.");
    const taken = answer(pd, "Approve all");
    expect(taken.code, taken.message).toBe(0);
    expect(taken.message).toBe('Recorded "Approve Plan" for alpha, correcting the Request Changes recorded before, with ' +
      `the plan as it stands now. ${notTaken("beta")}`);
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok, taken.message).toBe(true);
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok, taken.message).toBe(false);
    const asked = swarmState(pd);
    expect(asked.ask_type, JSON.stringify(asked)).toBe("plan-approval");
    expect((asked.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["beta"]);
    // Shown and answered, it is taken once, and the other stays approved.
    writeActiveDirectiveMarker(pd, {
      kind: "ask", stage: "code-generation", ask_type: "plan-approval", units: ["beta"],
      state_sha256: stateDigest(readFileSync(seededStateFile(pd), "utf-8")),
    });
    publishPlanApprovalAsk(pd, asked as unknown as Parameters<typeof publishPlanApprovalAsk>[1]);
    reply(pd, "good, approve it");
    expect(answer(pd, "Approve Plan").message).toContain('Recorded "Approve Plan" for beta');
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
  });

  // "Approve all", recorded plan by plan: the changed one never costs them the
  // approval they gave the other, so the order to run next stands once, last,
  // after the record that comes first.
  test("the changed plan's answer recorded first: the other's is asked for before next, and only the changed one comes back", () => {
    const { pd } = groupedProject();
    reply(pd, "approve all");
    addTo(instructionsFile(pd, "beta"), "Run the empty list test.");
    const taken = answer(pd, "Approve Plan", ["--units", "beta"]);
    expect(taken.recorded, taken.message).toBe("nothing");
    expect(taken.message.match(/run next/gi)?.length, taken.message).toBe(1);
    expect(taken.message.search(/run next/i)).toBeGreaterThan(taken.message.indexOf("Record the person's choice for alpha"));
    expect(taken.message).toBe(
      notTaken("beta", "Record the person's choice for alpha too, then run next and follow the step it returns."),
    );
    expect(answer(pd, "Approve Plan", ["--units", "alpha"]).message).toContain('Recorded "Approve Plan" for alpha.');
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok).toBe(true);
    expect((swarmState(pd).plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["beta"]);
  });
});

describe("nobody is asked twice", () => {
  // The rule reads no Guard Policy; most scopes ship it off.
  const POLICIES: Array<"strict" | "relaxed" | "off"> = ["strict", "relaxed", "off"];
  const recordedOnce = (proj: string): void => {
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(approvals(proj)).toBe(1);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  };

  test.each(POLICIES)("they edited the plan themselves, then approved it (Guard Policy %s)", (policy) => {
    const proj = project(policy);
    askFor(proj);
    writePlan(proj, EXTRA_STEP);
    reply(proj, "I added a step, approve it");
    recordedOnce(proj);
  });

  test("they edited the plan themselves, then picked Approve Plan in the question box", () => {
    const proj = project();
    askFor(proj);
    writePlan(proj, EXTRA_STEP);
    const asked = [{
      question: "Approve the code plan?", header: "Plan", multiSelect: false,
      options: PLAN_APPROVAL_CHOICES.map((label) => ({ label, description: "" })),
    }];
    const picked = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "AskUserQuestion",
        tool_input: { questions: asked },
        tool_response: { questions: asked, answers: { "Approve the code plan?": "Approve Plan" } },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(picked.status, picked.stderr).toBe(0);
    expect(approvals(proj)).toBe(1);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test.each(POLICIES)("they chose to edit the files, then said done (Guard Policy %s)", (policy) => {
    const proj = project(policy);
    askFor(proj);
    reply(proj, "I'll edit the files");
    expect(answer(proj, "I'll edit the files").code).toBe(0);
    writePlan(proj, EXTRA_STEP);
    reply(proj, "done");
    recordedOnce(proj);
  });

  test.each(POLICIES)("they answered after the changed plan was shown (Guard Policy %s)", (policy) => {
    const proj = project(policy);
    askFor(proj);
    reply(proj, "yes, fix them");
    writePlan(proj, EXTRA_STEP);
    expect(next(proj).ask_type).toBe("plan-approval");
    reply(proj, "approve");
    recordedOnce(proj);
  });

  test("they wrote again after the change, in another chat", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "yes, fix them");
    writePlan(proj, EXTRA_STEP);
    reply(proj, "good, approve it now", OTHER_SESSION);
    recordedOnce(proj);
  });

  test.each(POLICIES)("the plan did not change: the same text in CRLF, saved again, and a ticked step are the same plan (Guard Policy %s)", (policy) => {
    const proj = project(policy);
    askFor(proj);
    reply(proj, "yes");
    for (const path of [planFile(proj), instructionsFile(proj)]) {
      writeFileSync(path, readFileSync(path, "utf-8").replace("- [ ] Step 1", "- [x] Step 1").replace(/\n/g, "\r\n"), "utf-8");
    }
    recordedOnce(proj);
  });

  // A reply kept by a release that did not record how the plan stood then: the
  // plan as shown is what is known. Unchanged since, their yes is for it;
  // changed, nobody can tell when, so it is shown and asked once.
  test.each([[false, 1], [true, 0]] as const)(
    "a reply kept before an update (plan changed since it was shown: %s)", (changed, recorded) => {
      const proj = project();
      askFor(proj);
      reply(proj, "approve");
      const file = planApprovalRuntimeFile(proj, askRecordName(proj));
      const record = JSON.parse(readFileSync(file, "utf-8")) as { replies: Array<Record<string, unknown>> };
      expect(record.replies.length).toBe(1);
      for (const kept of record.replies) {
        expect(kept.plans).toBeDefined();
        delete kept.plans;
      }
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
      if (changed) writePlan(proj, EXTRA_STEP);
      const said = answer(proj, "Approve Plan");
      expect(approvals(proj), said.message).toBe(recorded);
      if (changed) expect(said.message).toBe(notTaken("this piece of work", undefined, "changed since the question was shown"));
      if (changed) expect(next(proj).ask_type).toBe("plan-approval");
      else expect(next(proj).plan_approval).toEqual({ status: "approved" });
    });

  // The same in edit mode: whether the plan is still as they left it is not
  // known, so it is shown and asked about once, as the plain question.
  test("a \"done\" kept before an update: the edited plan is asked about once, and their answer builds", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "I'll edit the files");
    expect(answer(proj, "I'll edit the files").code).toBe(0);
    writePlan(proj, EXTRA_STEP);
    reply(proj, "done");
    const file = planApprovalRuntimeFile(proj, askRecordName(proj));
    const record = JSON.parse(readFileSync(file, "utf-8")) as { replies: Array<Record<string, unknown>> };
    for (const kept of record.replies) delete kept.plans;
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
    const said = answer(proj, "Approve Plan");
    expect(said.recorded).toBe("nothing");
    expect(said.message).toBe(notTaken("this piece of work", undefined, "changed since the question was shown"));
    askedOnceMore(proj);
  });

  // The hook keeps their message whatever the plan's file holds at that moment.
  test("the plan cannot be read as they write: the reply is kept, and the plan as shown is what it approves", () => {
    const proj = project();
    askFor(proj);
    const shown = readFileSync(planFile(proj), "utf-8");
    writeFileSync(planFile(proj), "", "utf-8");
    reply(proj, "approve");
    writeFileSync(planFile(proj), shown, "utf-8");
    recordedOnce(proj);
  });

  test("a change they ask for in place of approving is still recorded, whatever changed since", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "no, use a lookup table");
    writePlan(proj, EXTRA_STEP);
    const recorded = answer(proj, "Request Changes: use a lookup table");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Request Changes"');
    expect(approvals(proj)).toBe(0);
  });
});
