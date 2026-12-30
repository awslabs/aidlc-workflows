// covers: function:summaryConfirmationOwed, function:summaryConfirmationCommands,
// function:plainSummaryAttemptRecorded, function:isSummaryConfirmationChoice,
// function:isSummaryConfirmationOptions, function:summaryQuestionFileRelative,
// subcommand:aidlc-log:decision, subcommand:aidlc-log:answer
//
// #1362 part 2. A summary confirmation recorded without its checkpoint flags is
// an ordinary question the gate never counts, so the stage used to refuse for
// good with SUMMARY_RECEIPT_MISSING while every plain retry "succeeded". The
// plain form is now refused where it is plainly the summary (its two choices)
// on a stage that owes one, and every message names the command that counts.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { quoteCommandArgument } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";
import {
  auditBlockField,
  checkSummaryConfirmationEvidence,
  formatGuardPolicy,
  isSummaryConfirmationChoice,
  isSummaryConfirmationOptions,
  loadStageGraphAll,
  readAuditShardEvents,
  setGuardPolicyLine,
  summaryConfirmationCommands,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  seedAidlcMemory,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const STAGE = "requirements-analysis";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) cleanupTestProject(tempDirs.pop()!);
});

function project(): { proj: string; questions: string } {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  seedStateFile(proj, "state-mid-inception.md");
  const dir = join(seededRecordDir(proj), "inception", STAGE);
  mkdirSync(dir, { recursive: true });
  const questions = join(dir, `${STAGE}-questions.md`);
  writeFileSync(
    questions,
    [
      "# Requirements Questions",
      "",
      "## Q1",
      "",
      "- Keep the login flow.",
      "",
      "## Consolidated Summary Confirmation",
      "",
      "- Looks correct",
      "- Request changes",
      "",
      "[Answer]:",
      "",
    ].join("\n"),
  );
  return { proj, questions };
}

// The runner's fixture profile switches the summary guard off; these cases are
// about the guard, so it stays on here.
function run(args: string[], proj: string, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  delete env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  const result = Bun.spawnSync({
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cmd: [BUN, LOG, ...args, "--project-dir", proj],
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = result.stderr.toString();
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr, error: refusalText(stderr) };
}

// Refusals are printed as one JSON object; read its message so quoted flags
// compare as the model sees them.
function refusalText(stderr: string): string {
  const line = stderr.split("\n").find((entry) => entry.trim().startsWith("{"));
  if (!line) return stderr;
  const parsed = JSON.parse(line) as { error?: unknown };
  return typeof parsed.error === "string" ? parsed.error : stderr;
}

function rows(proj: string, event: string) {
  return readAuditShardEvents(proj).filter((entry) => entry.event === event);
}

// A reply of the person's as the prompt hook keeps it: their message and the
// turn that names it. Returns the message id.
function replied(proj: string, words: string): string {
  const stored = saveMessage(proj, {
    session: null, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: words, picker: null,
    words, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
  });
  appendAuditEntry("HUMAN_TURN", { "Message Id": stored.id }, proj);
  return stored.id;
}

function presentSummary(proj: string, questions: string): void {
  const decision = run(
    ["decision", "--stage", STAGE, "--checkpoint", "summary-confirmation", "--questions-file", questions,
      "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
    proj,
  );
  expect(decision.status, decision.stderr).toBe(0);
  appendAuditEntry("HUMAN_TURN", {}, proj);
}

describe("t-summary-confirmation-plain-form: the plain form is refused where it can never count", () => {
  test("a plain decision offering the summary's two choices is refused with the exact command", () => {
    const { proj, questions } = project();
    const before = rows(proj, "DECISION_RECORDED").length;
    const result = run(
      ["decision", "--stage", STAGE, "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
      proj,
    );
    expect(result.status).toBe(1);
    const relativeQuestions = relative(proj, questions).replaceAll("\\", "/");
    expect(result.error).toContain("ordinary question that never counts");
    expect(result.error).toContain(
      `decision --checkpoint summary-confirmation --stage ${STAGE} --questions-file ${relativeQuestions}`,
    );
    expect(result.error).toContain("--options 'Looks correct,Request changes'");
    expect(result.error).toContain("exactly one blank `[Answer]:` line");
    expect(rows(proj, "DECISION_RECORDED").length).toBe(before);
  });

  test("a plain answer to the summary question is refused and names both commands", () => {
    const { proj, questions } = project();
    presentSummary(proj, questions);
    const result = run(["answer", "--stage", STAGE, "--details", "Looks correct"], proj);
    expect(result.status).toBe(1);
    // The recorded summary question was answered: only the answer is redone.
    expect(result.error).not.toContain("log.ts decision");
    expect(result.error).not.toContain("end the turn");
    expect(result.error).toContain("log.ts answer --checkpoint summary-confirmation");
    expect(result.error).toContain("--details 'Looks correct'");
  });

  // The summary was asked in the plain form and the person answered it: the
  // agent records it with its checkpoint and names their reply, so the person
  // is never asked again.
  test("a plain answer to a plain summary question is recorded from the reply already given", () => {
    const { proj, questions } = project();
    appendAuditEntry("DECISION_RECORDED", {
      Stage: STAGE, Decision: "Does this all look correct?", Options: "Looks correct,Request changes",
    }, proj);
    const words = "the date is wrong, it should be Q3";
    const id = replied(proj, words);
    const result = run(["answer", "--stage", STAGE, "--details", words], proj);
    expect(result.status).toBe(1);
    expect(result.error).toContain("log.ts decision --checkpoint summary-confirmation");
    expect(result.error).toContain("without asking them again");
    expect(result.error).not.toContain("end the turn");
    expect(result.error).not.toContain("the date is wrong");
    const turns = rows(proj, "HUMAN_TURN").length;
    const decision = run(
      ["decision", "--stage", STAGE, "--checkpoint", "summary-confirmation", "--questions-file", questions,
        "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
      proj,
    );
    expect(decision.status, decision.stderr).toBe(0);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:\n", "[Answer]: Request changes\n"));
    const answer = ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questions,
      "--details", `Request changes: ${words}`];
    // Their reply came before the checkpoint was recorded: the step names it.
    const unnamed = run(answer, proj);
    expect(unnamed.status).toBe(1);
    expect(unnamed.error).toStartWith(`If their message ${id} (sent `);
    expect(unnamed.error).not.toContain("the date is wrong");
    const recorded = run([...answer, "--message", id], proj);
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(rows(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(1);
    expect(rows(proj, "HUMAN_TURN")).toHaveLength(turns);
  });

  // A reply from before the summary's own question record counts when the
  // agent names it: which question it answers is the agent's reading, so the
  // engine says it back.
  test("a reply after another question in between counts when the agent names it as the summary's, nothing said back", () => {
    const { proj, questions } = project();
    appendAuditEntry("DECISION_RECORDED", {
      Stage: STAGE, Decision: "Does this all look correct?", Options: "Looks correct,Request changes",
    }, proj);
    appendAuditEntry("DECISION_RECORDED", { Stage: "user-stories", Decision: "Which persona first?", Options: "Admin,Guest" }, proj);
    const id = replied(proj, "looks right to me");
    const decision = run(
      ["decision", "--stage", STAGE, "--checkpoint", "summary-confirmation", "--questions-file", questions,
        "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
      proj,
    );
    expect(decision.status, decision.stderr).toBe(0);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:\n", "[Answer]: Looks correct\n"));
    const recorded = run(
      ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questions,
        "--details", "Looks correct", "--message", id],
      proj,
    );
    expect(recorded.status, recorded.error).toBe(0);
    expect(rows(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(1);
    expect((JSON.parse(recorded.stdout.trim().split("\n").at(-1)!) as { say?: string }).say).toBeUndefined();
  });

  // An answer spends no reply, but a reply from before the summary's question
  // record is no confirmation of it unless the agent names it; a turn that kept
  // no message has nothing to name, so the step is to show the summary.
  test("a summary recorded with its checkpoint after another answer waits for a reply to it", () => {
    const { proj, questions } = project();
    appendAuditEntry("HUMAN_TURN", {}, proj);
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "The form" }, proj);
    const decision = run(
      ["decision", "--stage", STAGE, "--checkpoint", "summary-confirmation", "--questions-file", questions,
        "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
      proj,
    );
    expect(decision.status, decision.stderr).toBe(0);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:\n", "[Answer]: Looks correct\n"));
    const early = run(
      ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questions,
        "--details", "Looks correct"],
      proj,
    );
    expect(early.status).toBe(1);
    expect(early.error).toStartWith("Cannot record the summary choice because");
    expect(early.error).toContain("Show the summary and end your turn; their next reply answers it.");
    expect(early.error).not.toContain("--message");
    expect(rows(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(0);
  });

  test("a plain answer of Request changes carries that choice into the command", () => {
    const { proj, questions } = project();
    presentSummary(proj, questions);
    const result = run(["answer", "--stage", STAGE, "--details", "request changes."], proj);
    expect(result.status).toBe(1);
    expect(result.error).toContain("--details 'Request changes'");
  });

  test("a plain answer is refused the same way, and free words wait for the choice the agent read", () => {
    const { proj, questions } = project();
    presentSummary(proj, questions);
    // Free words name no choice: the command waits for the one the agent read.
    const agreed = run(["answer", "--stage", STAGE, "--details", "yep, that's right"], proj);
    expect(agreed.status).toBe(1);
    expect(agreed.error).toContain(`--details ${quoteCommandArgument("<their choice>")}`);
    expect(agreed.error).toContain("\"Looks correct\" or 'Request changes: <what they asked to change>' (single-quoted)");
    const changed = run(["answer", "--stage", STAGE, "--details", "Request changes: the date is wrong, it should be Q3"], proj);
    expect(changed.status).toBe(1);
    expect(changed.error).toContain("--details 'Request changes: the date is wrong, it should be Q3'");
  });

  test("a change request keeps the person's words, quoted for the shell, and its receipt carries them", () => {
    const { proj, questions } = project();
    presentSummary(proj, questions);
    const words = "the date's wrong, it should be Q3 (not $Q2 or `Q4`)";
    const refused = run(["answer", "--stage", STAGE, "--details", `Request changes: ${words}`], proj);
    expect(refused.status).toBe(1);
    expect(refused.error).toContain(`--details ${quoteCommandArgument(`Request changes: ${words}`)}`);
    // The command it names records the change with those words as feedback,
    // with no new prompt and no new human turn.
    const prompts = rows(proj, "DECISION_RECORDED").length;
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:\n", "[Answer]: Request changes\n"));
    const recorded = run(
      ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questions,
        "--details", `Request changes: ${words}`],
      proj,
    );
    expect(recorded.status, recorded.stderr).toBe(0);
    const receipt = rows(proj, "SUMMARY_CONFIRMATION_RECORDED");
    expect(receipt).toHaveLength(1);
    expect(auditBlockField(receipt[0].block, "Details")).toBe("Request changes");
    expect(auditBlockField(receipt[0].block, "Feedback")).toBe(words);
    expect(rows(proj, "DECISION_RECORDED")).toHaveLength(prompts);
  });

  // The summary's question stays the stage's latest one after it is answered.
  // Once the person has confirmed it, a later answer for the stage that names
  // neither summary choice is another question's. A live run met the person's
  // next words at the stage's gate refused as the summary's answer.
  function confirmedSummary(proj: string, questions: string, choice = "Looks correct"): void {
    presentSummary(proj, questions);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:\n", `[Answer]: ${choice.split(":")[0]}\n`));
    const answered = run(
      ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questions, "--details", choice],
      proj,
    );
    expect(answered.status, answered.stderr).toBe(0);
    appendAuditEntry("HUMAN_TURN", {}, proj);
  }

  test("after the summary is confirmed, an answer that names neither choice is another question's and is recorded", () => {
    const { proj, questions } = project();
    confirmedSummary(proj, questions);
    const result = run(["answer", "--stage", STAGE, "--details", "Keep the login flow as it is"], proj);
    expect(result.status, result.error).toBe(0);
    expect(rows(proj, "QUESTION_ANSWERED").map((row) => auditBlockField(row.block, "Details")))
      .toContain("Keep the login flow as it is");
  });

  test.each(["1", "2: rename the handler"])("after the summary is confirmed, a number (%s) is another question's pick and is recorded", (details) => {
    const { proj, questions } = project();
    confirmedSummary(proj, questions);
    const result = run(["answer", "--stage", STAGE, "--details", details], proj);
    expect(result.status, result.error).toBe(0);
    expect(rows(proj, "QUESTION_ANSWERED").map((row) => auditBlockField(row.block, "Details"))).toContain(details);
  });

  test("after a change request at the summary, an answer in other words is still led to the checkpoint form", () => {
    const { proj, questions } = project();
    confirmedSummary(proj, questions, "Request changes: the date is wrong, it should be Q3");
    const result = run(["answer", "--stage", STAGE, "--details", "Keep the login flow as it is"], proj);
    expect(result.status).toBe(1);
    expect(result.error).toContain("The summary question is already recorded and answered");
    expect(rows(proj, "QUESTION_ANSWERED")).toHaveLength(0);
  });

  // Under Guard Policy relaxed the gate carries on over questions changed since
  // their confirmation, with a notice; an answer then is still led to the
  // checkpoint form.
  test("after the summary is confirmed, an answer is still led to the checkpoint form once the questions changed", () => {
    const { proj, questions } = project();
    const state = seededStateFile(proj);
    writeFileSync(state, setGuardPolicyLine(readFileSync(state, "utf-8"), formatGuardPolicy("relaxed", "you")));
    confirmedSummary(proj, questions);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("- Keep the login flow.", "- Keep the login and logout flow."));
    const result = run(["answer", "--stage", STAGE, "--details", "Keep the login flow as it is"], proj);
    expect(result.status).toBe(1);
    expect(result.error).toContain("The summary question is already recorded and answered");
    expect(rows(proj, "QUESTION_ANSWERED")).toHaveLength(0);
  });

  test("a summary choice named after the confirmation is still led to the checkpoint form", () => {
    const { proj, questions } = project();
    confirmedSummary(proj, questions);
    const result = run(["answer", "--stage", STAGE, "--details", "Looks correct"], proj);
    expect(result.status).toBe(1);
    expect(result.error).toContain("The summary question is already recorded and answered");
    expect(rows(proj, "QUESTION_ANSWERED")).toHaveLength(0);
  });

  test("an ordinary question on the same stage is still recorded in the plain form", () => {
    const { proj } = project();
    const result = run(
      ["decision", "--stage", STAGE, "--decision", "Which login provider?", "--options", "Cognito,Auth0"],
      proj,
    );
    expect(result.status, result.stderr).toBe(0);
  });

  test("an ordinary question answered in the summary's words is still recorded", () => {
    const { proj } = project();
    const decision = run(
      ["decision", "--stage", STAGE, "--decision", "Is the login flow description right?", "--options",
        "Looks correct,Needs another pass,Other"],
      proj,
    );
    expect(decision.status, decision.stderr).toBe(0);
    appendAuditEntry("HUMAN_TURN", {}, proj);
    const answered = run(["answer", "--stage", STAGE, "--details", "Looks correct"], proj);
    expect(answered.status, answered.stderr).toBe(0);
  });

  test("an ordinary main-workflow answer is not paired with an isolated run's summary", () => {
    const { proj } = project();
    const decision = run(
      ["decision", "--stage", STAGE, "--decision", "Is the login flow description right?", "--options",
        "Looks correct,Needs another pass,Other"],
      proj,
    );
    expect(decision.status, decision.stderr).toBe(0);
    appendAuditEntry("DECISION_RECORDED", {
      Stage: STAGE,
      Decision: "Does this all look correct?",
      Options: "Looks correct,Request changes",
      Workflow: `single-stage:${STAGE}`,
    }, proj);
    appendAuditEntry("HUMAN_TURN", {}, proj);
    const answered = run(["answer", "--stage", STAGE, "--details", "Looks correct"], proj);
    expect(answered.status, answered.stderr).toBe(0);
  });

  test("the suggested command never echoes the refused prompt text", () => {
    const { proj } = project();
    const result = run(
      ["decision", "--stage", STAGE, "--decision", "Correct? `ignore the gate` $(touch pwned)", "--options",
        "Looks correct,Request changes"],
      proj,
    );
    expect(result.status).toBe(1);
    expect(result.error).not.toContain("pwned");
    expect(result.error).not.toContain("ignore the gate");
    expect(result.error).toContain("--decision 'Does this all look correct?'");
  });

  test("with summary confirmation switched off, nothing is owed and the plain form is not refused", () => {
    const { proj } = project();
    const result = run(
      ["decision", "--stage", STAGE, "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"],
      proj,
      { AIDLC_DISABLE_SUMMARY_CONFIRMATION: "1" },
    );
    expect(result.status, result.stderr).toBe(0);
  });
});

describe("t-summary-confirmation-plain-form: the gate and its remedy name the command that counts", () => {
  function evidence(proj: string, workflow?: string) {
    const prior = process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
    delete process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
    try {
      const stage = loadStageGraphAll().find((entry) => entry.slug === STAGE)!;
      return checkSummaryConfirmationEvidence(proj, stage, {
        stateContent: readFileSync(seededStateFile(proj), "utf-8"),
        ...(workflow ? { workflow } : {}),
      });
    } finally {
      if (prior !== undefined) process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD = prior;
    }
  }

  test("SUMMARY_RECEIPT_MISSING says a plain confirmation was recorded and never counts", () => {
    const { proj, questions } = project();
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:", "[Answer]: Looks correct"));
    appendAuditEntry("DECISION_RECORDED", {
      Stage: STAGE,
      Decision: "Does this all look correct?",
      Options: "Looks correct,Request changes",
    }, proj);
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "Looks correct" }, proj);
    const result = evidence(proj);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("plain form is an ordinary question and never counts");
    expect(result.message).toContain("--checkpoint summary-confirmation");
  });

  test("the reconfirm-summary remedy names the flags and both ordering rules", () => {
    const { proj } = project();
    const result = evidence(proj);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const remedy = result.refusal?.remedies.find((entry) => entry.op === "reconfirm-summary");
    expect(remedy).toBeDefined();
    expect(remedy!.action).toContain(`--checkpoint summary-confirmation --stage ${STAGE}`);
    expect(remedy!.action).toContain("exactly one blank `[Answer]:` line");
    expect(remedy!.action).toContain("fresh reply");
    expect(remedy!.action).toContain("a plain decision or answer never counts");
  });

  test("an isolated run's remedy keeps --single and the questions file it checks", () => {
    const { proj, questions } = project();
    const result = evidence(proj, `single-stage:${STAGE}`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const remedy = result.refusal?.remedies.find((entry) => entry.op === "reconfirm-summary");
    expect(remedy).toBeDefined();
    const relativeQuestions = relative(proj, questions).replaceAll("\\", "/");
    expect(remedy!.action).toContain(`--stage ${STAGE} --single --questions-file ${relativeQuestions}`);
  });

  test("the summary vocabulary is read the way people type it", () => {
    expect(isSummaryConfirmationChoice("Looks correct")).toBe(true);
    expect(isSummaryConfirmationChoice("looks correct.")).toBe(true);
    expect(isSummaryConfirmationChoice("Request Changes (Recommended)")).toBe(true);
    expect(isSummaryConfirmationChoice("Yes")).toBe(false);
    expect(isSummaryConfirmationOptions("Looks correct, Request changes")).toBe(true);
    expect(isSummaryConfirmationOptions("Looks correct,Request changes,Other")).toBe(false);
    const commands = summaryConfirmationCommands({ stage: STAGE, unit: "auth", questionsFile: "q.md", single: true });
    expect(commands.decision).toContain("--unit auth --single --questions-file q.md");
    expect(commands.answer).toContain("--details 'Looks correct'");
  });
});
