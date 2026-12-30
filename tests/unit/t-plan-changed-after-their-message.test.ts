// covers: function:recordPlanApprovalAnswer, subcommand:aidlc-log:answer
//
// An approval is of the plan the person was shown. At the open code plan question
// a person answered "yes, fix them" (the review points left open); the agent
// fixed them, changed the plan, and recorded Approve Plan behind those words, and
// the build began on a plan they had not seen.
//
// These cases drive the real `next`, the real human-turn hook and the real
// `log answer`:
//
//   - a plan (or its test instructions) changed since the question was shown is
//     not approved by the answer to that question: `next` shows the changed plan
//     once, and their answer to it is recorded;
//   - nobody is asked twice who chose to edit the files and then said done, who
//     answered after the changed plan was shown, or whose plan did not change.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateCodeGenerationApproval } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { cleanupTestProject, cleanupWorktreeFixture, seededStateFile } from "../harness/fixtures.ts";
import {
  answer,
  askFor,
  auditText,
  BUN,
  created,
  groupedProject,
  next,
  ORCHESTRATE,
  project,
  reply,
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
const notTaken = (target: string, step = "Run next and follow the step it returns."): string =>
  "AIDLC Plan Approval: the plan or its test instructions changed since the question was shown. " +
  `Nothing was approved for ${target}. ${step}`;
const shownAgain = (proj: string): number => auditText(proj).split("**Event**: QUESTION_SHOWN").length - 1;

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

describe("the plan changed since the question was shown", () => {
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
    expect(taken.message).toBe(notTaken("this piece of work"));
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
  const recordedOnce = (proj: string): void => {
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(approvals(proj)).toBe(1);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  };

  test("they chose to edit the files, then said done", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "I'll edit the files");
    expect(answer(proj, "I'll edit the files").code).toBe(0);
    writePlan(proj, EXTRA_STEP);
    reply(proj, "done");
    recordedOnce(proj);
  });

  test("they answered after the changed plan was shown", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "yes, fix them");
    writePlan(proj, EXTRA_STEP);
    expect(next(proj).ask_type).toBe("plan-approval");
    reply(proj, "approve");
    recordedOnce(proj);
  });

  test("the plan did not change: the same text in CRLF, saved again, and a ticked step are the same plan", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "yes");
    for (const path of [planFile(proj), instructionsFile(proj)]) {
      writeFileSync(path, readFileSync(path, "utf-8").replace("- [ ] Step 1", "- [x] Step 1").replace(/\n/g, "\r\n"), "utf-8");
    }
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
