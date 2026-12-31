// covers: subcommand:aidlc-orchestrate:park, function:withdrawPlanApprovalReplies, function:planApprovalKeptReplyWaits
// covers: function:notePlanApprovalAskReply, function:parkLifted, subcommand:aidlc-state:unpark, subcommand:aidlc-log:answer
//
// A park takes back only the message that asked for it from the open code plan
// question. Seen live on Claude Code: with the plan question open, the person
// typed what to change, the agent asked in its own question box whether to
// change the plan now or stop, and the person picked the stop; the park then
// dropped the latest reply the plan question kept, which was their change, so
// the next chat asked "Approve the code plan?" with nothing of it. The
// conductor's own park (no --person-asked) dropped their "1" the same way.
// The stop is the person's latest turn in this chat, in the order the turns
// came, also in a team clone whose teammate's shard sorts after this one.
//
// What the person types while their own pause stands over the plan question
// is its reply once the work is picked up: an approval or a change typed then
// is taken by the agent's answer, not asked for again. Only their words are
// kept then: a pick in a question box is recorded by that answer, and words
// about something else record nothing. A chat never shown the question still
// gets it there first.
//
// Spawns the real engine and Claude Code's own human-turn hook.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, seededAuditShard, seededStateFile } from "../harness/fixtures.ts";
import { buildState, DISPATCHER, env, exec, next, ORCHESTRATE, say, SECOND_SESSION, SESSION } from "../harness/aidlc-input-corpus.ts";
import { stageDir, unitProject, writePlan } from "../harness/plan-approval-ask.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { planApprovalAskState, planApprovalKeptReplyWaits } from "../../dist/claude/.claude/tools/aidlc-plan-approval-ask.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const CHANGE = "use a Map for the titles in step 2 instead of an array";
const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

async function planQuestionOpen(): Promise<string> {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  await buildState(proj, "plan-question-open");
  return proj;
}

// The replies the open code plan question keeps, in order.
function kept(proj: string): string[] {
  const files = [...new Bun.Glob("**/ask-*.json").scanSync({ cwd: proj, dot: true })];
  return files.flatMap((file) =>
    (JSON.parse(readFileSync(join(proj, file), "utf-8")).replies ?? []).map((reply: { text: string }) => reply.text));
}

// A pick in the agent's own question box (Claude Code's AskUserQuestion).
async function pick(proj: string, question: string, options: string[], chosen: string): Promise<void> {
  const asked = [{ question, header: "Next", multiSelect: false, options: options.map((label) => ({ label, description: "" })) }];
  const hook = await exec([process.execPath, DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    env: env(proj),
    input: JSON.stringify({
      hook_event_name: "PostToolUse", session_id: SESSION, cwd: proj, tool_name: "AskUserQuestion",
      tool_input: { questions: asked }, tool_response: { questions: asked, answers: { [question]: chosen } },
    }),
  });
  expect(hook.status, `${hook.stdout}${hook.stderr}`).toBe(0);
}

async function park(proj: string, args: string[] = []): Promise<void> {
  const parked = await exec([process.execPath, ORCHESTRATE, "park", ...args, "--project-dir", proj], { cwd: proj, env: env(proj) });
  expect(parked.status, `${parked.stdout}${parked.stderr}`).toBe(0);
  expect(JSON.parse(parked.stdout).kind, parked.stdout).toBe("parked");
  const unparked = await exec([process.execPath, join(AIDLC_SRC, "tools", "aidlc-state.ts"), "unpark", "--project-dir", proj],
    { cwd: proj, env: env(proj) });
  expect(unparked.status, `${unparked.stdout}${unparked.stderr}`).toBe(0);
}

describe("a park takes back only the message that asked for it", () => {
  test("a stop picked in the agent's own question box leaves the change they typed before it", async () => {
    const proj = await planQuestionOpen();
    await say(proj, CHANGE, "claude");
    await pick(proj, "What would you like to do with the plan?", ["Revise the plan now", "Stop here for today"],
      "Stop here for today");
    await park(proj, ["--person-asked"]);
    expect(kept(proj)).toEqual([CHANGE]);
    expect(planApprovalKeptReplyWaits(proj)).toBe(true);
  });

  test("a stop they typed is taken back, and their reply before it stays", async () => {
    const proj = await planQuestionOpen();
    await say(proj, CHANGE, "claude");
    await say(proj, "let's stop here for today", "claude");
    await park(proj, ["--person-asked"]);
    expect(kept(proj)).toEqual([CHANGE]);
  });

  test("in a team clone, a teammate's shard that sorts after this one does not stand in for the stop", async () => {
    const proj = await planQuestionOpen();
    await say(proj, CHANGE, "claude");
    await say(proj, "let's stop here for today", "claude");
    const mine = seededAuditShard(proj);
    writeFileSync(join(dirname(mine), `zz-teammate-${basename(mine)}`), [
      "## HUMAN_TURN", "**Timestamp**: 2026-01-01T00:00:01Z", "**Event**: HUMAN_TURN",
      "**Session**: 01995000-7a11-7000-8000-0000000000aa", "**Origin**: person",
      "**Source**: typed", "**Message Id**: aaaaaaaa", "", "---", "",
    ].join("\n"));
    await park(proj, ["--person-asked"]);
    expect(kept(proj)).toEqual([CHANGE]);
  });

  test("the conductor's own park leaves their reply for the plan question", async () => {
    const proj = await planQuestionOpen();
    await say(proj, "1", "claude");
    await park(proj);
    expect(kept(proj)).toEqual(["1"]);
    const answer = await exec([process.execPath, join(AIDLC_SRC, "tools", "aidlc-log.ts"), "answer", "--stage",
      "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan", "--project-dir", proj],
      { cwd: proj, env: env(proj) });
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect((await next(proj, [])).directive?.kind).toBe("run-stage");
  });
});

const STATE_TOOL = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const LOG_TOOL = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const STOP = "let's stop here for today";
const APPROVE = "Looks good, approve the plan.";
const PLAN_CHOICES = ["Approve Plan", "Request Changes", "I'll edit the files"];
// The one place the agent writes the person's words for `next --request-file`.
const REQUEST_FILE = "aidlc/.aidlc-engine/request-text/request.txt";

// They stop, and the agent pauses the work as theirs.
async function pause(proj: string): Promise<void> {
  await say(proj, STOP, "claude");
  const parked = await exec([process.execPath, ORCHESTRATE, "park", "--person-asked", "--project-dir", proj],
    { cwd: proj, env: env(proj) });
  expect(JSON.parse(parked.stdout).kind, `${parked.stdout}${parked.stderr}`).toBe("parked");
}

// The agent picks the work up with their words: the resume, the unpark it
// names, then the step it names again.
async function pickUp(proj: string, words: string, session = SESSION): Promise<string> {
  mkdirSync(join(proj, dirname(REQUEST_FILE)), { recursive: true });
  writeFileSync(join(proj, REQUEST_FILE), words, "utf-8");
  const resume = await next(proj, ["--resume", "--request-file", REQUEST_FILE], { session });
  const message = String(resume.directive?.message ?? "");
  expect(message, resume.out).toContain("unpark");
  const unparked = await exec([process.execPath, STATE_TOOL, "unpark", "--project-dir", proj], { cwd: proj, env: env(proj, { session }) });
  expect(unparked.status, `${unparked.stdout}${unparked.stderr}`).toBe(0);
  const again = /re-run `next ([^`]+)`/.exec(message)?.[1];
  expect(again, message).toBeDefined();
  const step = await next(proj, (again as string).split(" "), { session });
  expect(step.directive?.kind, step.out).toBe("print");
  return String(step.directive?.message ?? "");
}

// The agent's record of the choice it read.
async function answer(proj: string, details: string, extra: string[] = [], session = SESSION): Promise<{ status: number; message: string }> {
  const run = await exec([process.execPath, LOG_TOOL, "answer", "--stage", "code-generation", "--checkpoint", "plan-approval",
    "--details", details, ...extra, "--project-dir", proj], { cwd: proj, env: env(proj, { session }) });
  const line = `${run.stdout}\n${run.stderr}`.split("\n").find((entry) => entry.startsWith("{"));
  const parsed = line === undefined ? {} : JSON.parse(line) as { message?: string; error?: string };
  return { status: run.status, message: parsed.message ?? parsed.error ?? `${run.stdout}${run.stderr}` };
}

// The choices on the question's own record.
function results(proj: string): string[] {
  const files = [...new Bun.Glob("**/ask-*.json").scanSync({ cwd: proj, dot: true })];
  return files.flatMap((file) =>
    (JSON.parse(readFileSync(join(proj, file), "utf-8")).results ?? []).map((result: { choice: string }) => result.choice));
}

// The plan question's answers on the work's record.
function planAnswers(proj: string): string[] {
  return readAuditShardEvents(proj)
    .filter((row) => ["QUESTION_ANSWERED", "PLAN_APPROVAL_RECORDED"].includes(row.event) &&
      auditBlockField(row.block, "Checkpoint") === "plan-approval")
    .map((row) => row.event);
}

describe("what the person types while their own pause stands is kept for the code plan question", () => {
  test("an approval typed while their pause stands is taken once the work is picked up, and the question is not asked again", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    await say(proj, APPROVE, "claude");
    expect(kept(proj)).toEqual([APPROVE]);
    expect(await pickUp(proj, APPROVE)).toContain("The code plan question is open, and the person's reply may answer it.");
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect((await next(proj, [])).directive?.kind).toBe("run-stage");
  });

  // The step is not open under the pause, so the hook reads how the plan stands
  // through the pause it lifts: their own edit made there is what they approve.
  test("a plan they edited and approved while their pause stands is taken once the work is picked up, and not asked about again", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    const plan = join(stageDir(proj), "code-generation-plan.md");
    writeFileSync(plan, readFileSync(plan, "utf-8").replace("- [ ] Step 2:", "- [ ] Step 2: say why in the message, and"), "utf-8");
    await say(proj, "I added a line to step 2, approve it.", "claude");
    expect(await pickUp(proj, "I added a line to step 2, approve it."))
      .toContain("The code plan question is open, and the person's reply may answer it.");
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(planAnswers(proj).filter((event) => event === "PLAN_APPROVAL_RECORDED").length).toBe(1);
    expect((await next(proj, [])).directive?.kind).toBe("run-stage");
  });

  test("a change typed while their pause stands is their Request Changes once the work is picked up", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    const change = "Change step 2 to keep the titles in a Map instead of an array.";
    await say(proj, change, "claude");
    expect(kept(proj)).toEqual([change]);
    await pickUp(proj, change);
    const recorded = await answer(proj, "Request Changes: keep the titles in a Map instead of an array");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Request Changes"');
    const revise = (await next(proj, [])).directive as { kind?: string; plan_approval?: { status?: string } } | null;
    expect(revise?.kind, JSON.stringify(revise)).toBe("run-stage");
    expect(revise?.plan_approval?.status).toBe("revise");
  });

  test("words about something else typed while their pause stands are kept whole and nothing is recorded from them", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    const question = "What does the test in step 1 check?";
    await say(proj, question, "claude");
    expect(kept(proj)).toEqual([question]);
    await pickUp(proj, question);
    expect(planAnswers(proj)).toEqual([]);
    expect(planApprovalAskState(proj)).toBe("unanswered");
  });

  test("a pick in a question box while their pause stands is kept as their words, and recorded by the answer once the work is picked up", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    await pick(proj, "Approve the code plan?", PLAN_CHOICES, "Approve Plan");
    expect(kept(proj)).toEqual(["Approve Plan"]);
    expect(planAnswers(proj)).toEqual([]);
    await pickUp(proj, "Approve Plan");
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
  });

  test("after a change asked for with a stop, an Approve Plan picked in a box during the pause records nothing until the work is picked up", async () => {
    const proj = await planQuestionOpen();
    await say(proj, "Use a Map for the titles in step 2, and let's stop here for today.", "claude");
    const asked = await answer(proj, "Request Changes: use a Map for the titles in step 2", ["--park"]);
    expect(asked.message).toContain("parked");
    await pick(proj, "Approve the code plan?", PLAN_CHOICES, "Approve Plan");
    expect(kept(proj)).toEqual(["Approve Plan"]);
    expect(results(proj)).toEqual(["request-changes"]);
    await pickUp(proj, "Approve Plan");
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
  });

  test("in a chat that was never shown the question, words typed while the pause stands get the question there first", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    await say(proj, APPROVE, "claude", { session: SECOND_SESSION });
    expect(kept(proj)).toEqual([APPROVE]);
    expect(await pickUp(proj, APPROVE, SECOND_SESSION)).toContain("The code plan question is open, and this chat has not shown it yet.");
    expect(kept(proj)).toEqual([]);
    const refused = await answer(proj, "Approve Plan", [], SECOND_SESSION);
    expect(refused.status).not.toBe(0);
    expect(refused.message).toContain("The person has not replied to the plan question since it was shown.");
  });

  test("a Unit's code plan question under unit-major keeps an approval typed while the pause stands", async () => {
    const proj = unitProject("unit-a");
    projects.push(proj);
    // A real state holds the Runtime State section the park writes under.
    writeFileSync(seededStateFile(proj), readFileSync(seededStateFile(proj), "utf-8")
      .replace("- **Guard Policy**: relaxed (set by you)", "- **Guard Policy**: relaxed (set by you)\n- **Construction Iteration**: unit-major")
      .replace("## Stage Progress", "## Runtime State\n- **Revision Count**: 0\n\n## Stage Progress"), "utf-8");
    writePlan(proj, "", "unit-a");
    expect((await next(proj, [])).directive?.ask_type).toBe("plan-approval");
    await pause(proj);
    await say(proj, APPROVE, "claude");
    expect(kept(proj)).toEqual([APPROVE]);
    await pickUp(proj, APPROVE);
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan" for unit-a');
  });

  test("in a team clone whose teammate's shard sorts after this one, an approval typed while the pause stands is taken", async () => {
    const proj = await planQuestionOpen();
    await say(proj, STOP, "claude");
    const mine = seededAuditShard(proj);
    writeFileSync(join(dirname(mine), `zz-teammate-${basename(mine)}`), [
      "## HUMAN_TURN", "**Timestamp**: 2026-01-01T00:00:01Z", "**Event**: HUMAN_TURN",
      "**Session**: 01995000-7a11-7000-8000-0000000000aa", "**Origin**: person",
      "**Source**: typed", "**Message Id**: aaaaaaaa", "", "---", "",
    ].join("\n"));
    const parked = await exec([process.execPath, ORCHESTRATE, "park", "--person-asked", "--project-dir", proj],
      { cwd: proj, env: env(proj) });
    expect(JSON.parse(parked.stdout).kind, `${parked.stdout}${parked.stderr}`).toBe("parked");
    expect(kept(proj)).toEqual([]);
    await say(proj, APPROVE, "claude");
    expect(kept(proj)).toEqual([APPROVE]);
    await pickUp(proj, APPROVE);
    const recorded = await answer(proj, "Approve Plan");
    expect(recorded.status, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
  });

  test("a routing question asked while their pause stands keeps its own answer, and their words before it stay for the plan question", async () => {
    const proj = await planQuestionOpen();
    await pause(proj);
    const change = "Change step 2 to keep the titles in a Map instead of an array.";
    // An /aidlc line over the pause is read against the work, which can ask where it belongs.
    await say(proj, `/aidlc ${change}`, "claude");
    mkdirSync(join(proj, dirname(REQUEST_FILE)), { recursive: true });
    writeFileSync(join(proj, REQUEST_FILE), change, "utf-8");
    const reading = await next(proj, ["--request-file", REQUEST_FILE]);
    const request = /`[^`]* next (--request [0-9a-f]{8})`/.exec(String(reading.directive?.message ?? ""))?.[1];
    expect(request, reading.out).toBeDefined();
    const routing = await next(proj, (request as string).split(" "));
    expect(routing.directive?.ask_type, routing.out).toBe("new-work-routing");
    await say(proj, "1", "claude");
    expect(kept(proj)).toEqual([change]);
  });

  test("a pause the agent made keeps nothing typed during it, as before", async () => {
    const proj = await planQuestionOpen();
    const parked = await exec([process.execPath, ORCHESTRATE, "park", "--project-dir", proj], { cwd: proj, env: env(proj) });
    expect(JSON.parse(parked.stdout).kind, `${parked.stdout}${parked.stderr}`).toBe("parked");
    await say(proj, APPROVE, "claude");
    expect(kept(proj)).toEqual([]);
  });
});
