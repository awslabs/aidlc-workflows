// covers: subcommand:aidlc-log:answer, subcommand:aidlc-log:decision, function:openQuestionAnswer, audit:ARTIFACT_REUSED
//
// At a stage that already has its documents, the agent asks the person whether to keep them, change them or redo the
// stage, and logs that question with its kind (`--question-kind artifact-reuse`). The person answers in their own
// words, here in a new chat that was shown the question again. One command, `log answer` with the exact choice,
// records that choice for the stage's documents (ARTIFACT_REUSED) and answers the question, with the person's words
// beside it, so the record holds what they chose and no later chat asks again. The step that shows the question names
// that command for each choice and goes on with bare `next`. What stays as it was: their own sentence passed as the
// answer records no choice for the documents; a question logged without the kind is answered as before; the reuse
// command alone records the choice and leaves the question open; Reverse Engineering keeps its own reuse command; the
// stage's next step carries no recorded choice. Mechanism: the shipped tools and the human-turn hook on the answers
// corpus fixture, with production guards; no agent runs.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { askedQuestionFields, questionShows } from "../../dist/claude/.claude/tools/aidlc-questions.ts";
import { REUSE_CHOICES, REUSE_QUESTION, STAGE, buildQuestion, writeStageFiles } from "../harness/aidlc-answers-corpus.ts";
import { DISPATCHER, SECOND_SESSION, SESSION, env, exec, next, say, type Exec } from "../harness/aidlc-input-corpus.ts";
import { cleanupTestProject, createOrchestrationTestProject, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const KIND = "artifact-reuse";
const REPLY = "keep it but add the offline requirement";
const OPTIONS = REUSE_CHOICES.join(",");
// The chat that asked is SESSION (the fixture's); the person comes back in a second chat, and a third one opens later.
const CHAT = { session: SECOND_SESSION };
const LATER = { session: "01995000-7a11-7000-8000-00000000d003" };

const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

const documents = (proj: string, stage = STAGE) => join(seededRecordDir(proj), "inception", stage);
const rowsOf = (proj: string, event: string) => readAuditShardEvents(proj).filter((row) => row.event === event);
const boxOf = (proj: string, stage = STAGE) =>
  readFileSync(seededStateFile(proj), "utf-8").split("\n").find((line) => line.includes(`] ${stage} `)) ?? "";

/** An engine command as the agent runs it, through the dispatcher, from the project folder. */
function engine(proj: string, args: string[], chat = CHAT): Promise<Exec> {
  return exec([process.execPath, DISPATCHER, "engine", ...args], { cwd: proj, env: env(proj, chat) });
}

/** The question's row as `log decision --question-kind artifact-reuse` writes it, in the chat that asked it. */
function askedWithKind(proj: string, stage = STAGE): void {
  appendAuditEntry("DECISION_RECORDED", {
    Stage: stage,
    Decision: REUSE_QUESTION,
    Options: OPTIONS,
    "Question Kind": KIND,
    ...askedQuestionFields(proj, { type: KIND, shows: questionShows([REUSE_QUESTION, OPTIONS]), chat: SESSION }),
  }, proj);
}

/** Requirements Analysis under way with its requirements.md, and the question asked (`kind`: with its kind; `real`:
 * through `log decision` itself rather than its row). */
async function asked(how: { kind: boolean; real?: boolean }): Promise<string> {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  if (how.kind && how.real) {
    await buildQuestion(proj, "reopened-stage");
    return proj;
  }
  await buildQuestion(proj, "jump-target");
  writeStageFiles(proj, false);
  if (how.kind) {
    askedWithKind(proj);
  } else {
    const logged = await exec([process.execPath, DISPATCHER, "engine", "log", "decision", "--stage", STAGE,
      "--decision", REUSE_QUESTION, "--options", OPTIONS], { cwd: proj, env: env(proj) });
    expect(logged.status, `${logged.stdout}${logged.stderr}`).toBe(0);
  }
  return proj;
}

/** The person comes back in a new chat: `/aidlc`, the step that shows the question again, and their typed reply. */
async function comesBack(proj: string, reply = REPLY): Promise<{ entry: Exec }> {
  expect((await say(proj, "/aidlc", "claude", CHAT)).status).toBe(0);
  const entry = await engine(proj, ["orchestrate", "next", "--entry"]);
  expect(entry.status, entry.stderr).toBe(0);
  expect((await say(proj, reply, "claude", CHAT)).status).toBe(0);
  return { entry };
}

/** Whether a chat opened later is shown the question again. */
async function laterChatAsksAgain(proj: string): Promise<boolean> {
  expect((await say(proj, "/aidlc", "claude", LATER)).status).toBe(0);
  const entry = await engine(proj, ["orchestrate", "next", "--entry"], LATER);
  return entry.stdout.includes(REUSE_QUESTION) && JSON.parse(entry.stdout.trim()).kind === "print";
}

const messageOf = (run: Exec): string => String((JSON.parse(run.stdout.trim()) as { message?: unknown }).message ?? "");
const lastJson = (text: string): Record<string, unknown> =>
  JSON.parse(text.trim().split("\n").findLast((line) => line.startsWith("{")) ?? "{}") as Record<string, unknown>;

describe("t-reuse-choice-answers-the-question: one command records the choice and answers the question", () => {
  test("Modify, read from the person's own words, is recorded for the documents and answers the question, with their words beside it", async () => {
    const proj = await asked({ kind: true });
    await comesBack(proj);
    const before = { requirements: readFileSync(join(documents(proj), "requirements.md"), "utf-8"), box: boxOf(proj) };
    const answer = await engine(proj, ["log", "answer", "--stage", STAGE, "--details", "Modify"]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect(lastJson(answer.stdout)).toMatchObject({ emitted: "QUESTION_ANSWERED", reuse: "modify" });
    const reused = rowsOf(proj, "ARTIFACT_REUSED");
    expect(reused, "the choice for the documents").toHaveLength(1);
    expect(auditBlockField(reused[0].block, "Stage")).toBe(STAGE);
    expect(auditBlockField(reused[0].block, "Decision")).toBe("modify");
    expect(auditBlockField(reused[0].block, "Artifacts")).toBe(`inception/${STAGE}/`);
    const answered = rowsOf(proj, "QUESTION_ANSWERED");
    expect(answered).toHaveLength(1);
    expect(auditBlockField(answered[0].block, "Details")).toBe("Modify");
    expect(auditBlockField(answered[0].block, "Person Reply")).toContain(REPLY);
    // The choice first, then the answer: a failed second write leaves the question open for a retry.
    const order = readAuditShardEvents(proj).map((row) => row.event);
    expect(order.indexOf("ARTIFACT_REUSED")).toBeLessThan(order.indexOf("QUESTION_ANSWERED"));
    expect(rowsOf(proj, "STAGE_JUMPED")).toHaveLength(0);
    expect(readFileSync(join(documents(proj), "requirements.md"), "utf-8")).toBe(before.requirements);
    expect(boxOf(proj)).toBe(before.box);
    expect(await laterChatAsksAgain(proj)).toBe(false);
  });

  test.each([
    ["Keep", "keep"],
    ["Redo from scratch", "redo"],
    ["1. Keep (Recommended)", "keep"],
  ])("the answer %p records the choice %p for the documents and answers the question", async (details, decision) => {
    const proj = await asked({ kind: true });
    await comesBack(proj, details === "Redo from scratch" ? "start it over" : "leave it as it is");
    const answer = await engine(proj, ["log", "answer", "--stage", STAGE, "--details", details]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    const reused = rowsOf(proj, "ARTIFACT_REUSED");
    expect(reused).toHaveLength(1);
    expect(auditBlockField(reused[0].block, "Decision")).toBe(decision);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(1);
    expect(await laterChatAsksAgain(proj)).toBe(false);
  });

  test("the question logged through log decision itself, as the live check sets it up: Modify records both rows", async () => {
    const proj = await asked({ kind: true, real: true });
    await comesBack(proj);
    const answer = await engine(proj, ["log", "answer", "--stage", STAGE, "--details", "Modify"]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect(rowsOf(proj, "ARTIFACT_REUSED").map((row) => auditBlockField(row.block, "Decision"))).toEqual(["modify"]);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(1);
  });
});

describe("t-reuse-choice-answers-the-question: the step names the command for each choice", () => {
  const perChoice = (message: string) => {
    expect(message).toContain(`answer --stage ${STAGE} --details Keep`);
    expect(message).toContain(`answer --stage ${STAGE} --details Modify`);
    expect(message).toContain(`answer --stage ${STAGE} --details 'Redo from scratch'`);
    expect(message).toMatch(/then run bare `[^`]*aidlc-orchestrate\.ts next` and follow the step it returns/);
    expect(message).not.toContain("from where you asked");
  };

  test("shown again in a new chat, and once their reply is in, the step names the answer for Keep, Modify and Redo from scratch", async () => {
    const proj = await asked({ kind: true });
    const { entry } = await comesBack(proj);
    perChoice(messageOf(entry));
    const reply = await next(proj, [], CHAT);
    expect(reply.directive?.kind, reply.out).toBe("print");
    perChoice(String(reply.directive?.message ?? ""));
  });
});

describe("t-reuse-choice-answers-the-question: what stays as it was", () => {
  test("their own sentence passed as the answer is recorded as their reply, with no choice for the documents", async () => {
    const proj = await asked({ kind: true });
    await comesBack(proj);
    const answer = await engine(proj, ["log", "answer", "--stage", STAGE, "--details", REPLY]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(1);
    expect(rowsOf(proj, "ARTIFACT_REUSED")).toHaveLength(0);
  });

  test("a question logged without the kind: the step names the one answer command, and the answer records no choice for the documents", async () => {
    const proj = await asked({ kind: false });
    const { entry } = await comesBack(proj);
    const message = messageOf(entry);
    expect(message).toMatch(new RegExp(
      "When they answer it, its choices are 1\\. Keep and 2\\. Modify and 3\\. Redo from scratch; record the choice they " +
        `made, as you read it from their reply, with \`[^\`]*aidlc-log\\.ts answer --stage ${STAGE} --details '<their choice>'\` ` +
        "\\(with the checkpoint flags that question was logged with, when it has them\\), then carry on with " +
        `"${STAGE}" from where you asked and run bare \`[^\`]*aidlc-orchestrate\\.ts next\` the next time you need the ` +
        "engine\\. If they say something else, pass their words to `next` and follow what it returns\\.$",
    ));
    const answer = await engine(proj, ["log", "answer", "--stage", STAGE, "--details", "Modify"]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(1);
    expect(rowsOf(proj, "ARTIFACT_REUSED")).toHaveLength(0);
  });

  test("the reuse command alone records the choice and leaves the question open, so a later chat is shown it again", async () => {
    const proj = await asked({ kind: true });
    await comesBack(proj);
    const reused = await engine(proj, ["state", "reuse-artifact", STAGE, "--decision", "modify", "--artifacts", "requirements.md"]);
    expect(reused.status, `${reused.stdout}${reused.stderr}`).toBe(0);
    expect(rowsOf(proj, "ARTIFACT_REUSED")).toHaveLength(1);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(0);
    expect(await laterChatAsksAgain(proj)).toBe(true);
  });

  test("at Reverse Engineering, Keep through the answer records the answer only: that stage keeps its own reuse command", async () => {
    const proj = createOrchestrationTestProject();
    projects.push(proj);
    await buildQuestion(proj, "jump-target");
    const state = seededStateFile(proj);
    writeFileSync(state, readFileSync(state, "utf-8")
      .replace("- [x] reverse-engineering ", "- [-] reverse-engineering ")
      .replace("- [-] requirements-analysis ", "- [ ] requirements-analysis ")
      .replace("- **Current Stage**: requirements-analysis", "- **Current Stage**: reverse-engineering"), "utf-8");
    appendAuditEntry("STAGE_STARTED", { Stage: "reverse-engineering" }, proj);
    askedWithKind(proj, "reverse-engineering");
    expect((await say(proj, "keep what is there", "claude", CHAT)).status).toBe(0);
    const answer = await engine(proj, ["log", "answer", "--stage", "reverse-engineering", "--details", "Keep"]);
    expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
    expect(rowsOf(proj, "QUESTION_ANSWERED")).toHaveLength(1);
    expect(rowsOf(proj, "ARTIFACT_REUSED")).toHaveLength(0);
  });

  test("after a recorded Modify, the stage's next step carries no recorded choice", async () => {
    const proj = await asked({ kind: true });
    await comesBack(proj);
    expect((await engine(proj, ["log", "answer", "--stage", STAGE, "--details", "Modify"])).status).toBe(0);
    const step = await next(proj, [], CHAT);
    expect(step.directive?.kind, step.out.slice(0, 600)).toBe("run-stage");
    expect(step.directive?.artifact_reuse).toBeUndefined();
  });
});

describe("t-reuse-choice-answers-the-question: log decision takes the kind", () => {
  test("the kind is written on the question's row, as the row these cases write has it; an unknown kind names all four", async () => {
    const proj = await asked({ kind: true, real: true });
    const real = rowsOf(proj, "DECISION_RECORDED").at(-1)!;
    const fields = ["Stage", "Decision", "Options", "Question Kind", "Question Type"];
    askedWithKind(proj);
    const written = rowsOf(proj, "DECISION_RECORDED").at(-1)!;
    for (const field of fields) expect(auditBlockField(written.block, field), field).toBe(auditBlockField(real.block, field));
    expect(auditBlockField(real.block, "Question Kind")).toBe(KIND);
    const refused = await exec([process.execPath, DISPATCHER, "engine", "log", "decision", "--stage", STAGE,
      "--decision", "Which one?", "--options", "One,Two", "--question-kind", "not-a-kind"], { cwd: proj, env: env(proj) });
    expect(refused.status).not.toBe(0);
    const said = String(lastJson(`${refused.stdout}\n${refused.stderr}`).error ?? "");
    for (const kind of ["answer-mode", "learnings-note", "assumption-confirmation", KIND]) {
      expect(said, `${refused.stdout}${refused.stderr}`).toContain(`"${kind}"`);
    }
  });
});
