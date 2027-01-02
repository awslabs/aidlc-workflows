// covers: subcommand:aidlc-log:decision, subcommand:aidlc-log:answers, audit:DECISION_RECORDED, audit:QUESTION_REPLIED
// covers: function:recommendedChoices, hook:aidlc-record-human-turn
//
// A question records which of its choices the agent recommended, beside its
// choices and the answer, so a report can say whether the person followed it.
// `log decision` records recommended labels by position. The human-turn hook
// carries them into each matching picker reply. "(Recommended)" labels
// still work, and `log answers` lists `recommended` only when the row has it.
//
// Mechanism: function - `log decision`, `log answers` and the human-turn hook
// (Claude Code's envelope, and Codex's through its adapter) on a seeded
// project; no agent runs.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField,
  optionsList,
  readAuditShardEvents,
  writeSessionPidEntry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { DISPATCHER, env, exec, SESSION } from "../harness/aidlc-input-corpus.ts";
import {
  AIDLC_SRC, cleanupTestProject, FIXTURES_DIR, REPO_ROOT, seededRecordDir, seededStateFile, setupIntegrationProject,
} from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const STAGE = "requirements-analysis";
const QUESTION = "How should letters outside A-Z be lowercased?";
const LABELS = ["toLowerCase() (Recommended)", "toLocaleLowerCase() default", "toLocaleLowerCase(lang)"];

const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

// Requirements Analysis running, as a person meets it after the answer mode.
function requirements(): string {
  const proj = setupIntegrationProject();
  projects.push(proj);
  writeFileSync(seededStateFile(proj), readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8"), "utf-8");
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE }, proj);
  return proj;
}

async function log(proj: string, args: string[]): Promise<string> {
  const run = await exec(
    [process.execPath, DISPATCHER, "engine", "log", ...args, "--project-dir", proj],
    { cwd: proj, env: env(proj) },
  );
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

const decision = (proj: string, choices: string[], question = QUESTION) =>
  log(proj, ["decision", "--stage", STAGE, "--decision", question, ...choices]);

const rows = (proj: string, event: string) => readAuditShardEvents(proj).filter((row) => row.event === event);
const latest = (proj: string, event: string) => rows(proj, event).at(-1)!;
const field = (proj: string, event: string, name: string) => auditBlockField(latest(proj, event).block, name);

// The person types a reply, through the prompt hook.
async function says(proj: string, prompt: string): Promise<void> {
  const run = await exec([process.execPath, join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: proj, env: env(proj),
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, cwd: proj, prompt }),
  });
  expect(run.status, run.stderr).toBe(0);
}

type PickerQuestion = { question: string; labels: string[]; answer: string; multiSelect?: boolean };

// The person picks in Claude Code's question box.
async function claudeBatch(proj: string, items: PickerQuestion[]): Promise<void> {
  const questions = items.map(({ question, labels, multiSelect = false }) => ({
    question, header: "Choices", multiSelect, options: labels.map((label) => ({ label, description: "" })),
  }));
  const answers = Object.fromEntries(items.map(({ question, answer }) => [question, answer]));
  const run = await exec([process.execPath, join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: proj, env: env(proj),
    input: JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION, cwd: proj,
      tool_input: { questions }, tool_response: { questions, answers },
    }),
  });
  expect(run.status, run.stderr).toBe(0);
}

const claudeBox = (proj: string, labels: string[], answer: string, multiSelect = false) =>
  claudeBatch(proj, [{ question: QUESTION, labels, answer, multiSelect }]);

// The person picks in Codex's question box, through the Codex adapter.
async function codexBatch(proj: string, items: PickerQuestion[]): Promise<void> {
  const codexTree = join(proj, ".codex");
  if (!existsSync(codexTree)) cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), codexTree, { recursive: true });
  writeSessionPidEntry(proj, process.pid, SESSION);
  const questions = items.map(({ question, labels }, index) => ({
    id: `q${index + 1}`, header: "Choices", question, options: labels.map((label) => ({ label, description: "" })),
  }));
  const answers = Object.fromEntries(questions.map(({ id }, index) => [id, { answers: [items[index].answer] }]));
  const input = {
    hook_event_name: "PostToolUse", tool_name: "request_user_input", session_id: SESSION, turn_id: "t1", cwd: proj,
    tool_input: { questions },
    tool_response: JSON.stringify({ answers }),
  };
  const unset = { ...env(proj), CLAUDE_PROJECT_DIR: undefined, USER_PROMPT: undefined, CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined };
  const run = await exec([process.execPath, join(codexTree, "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], {
    cwd: proj, env: unset, input: JSON.stringify(input),
  });
  expect(run.status, run.stderr).toBe(0);
}

const codexBox = (proj: string, labels: string[], answer: string) => codexBatch(proj, [{ question: QUESTION, labels, answer }]);

// A row as the record keeps it, its timestamp and new id masked.
const masked = (block: string) =>
  block.replace(/^\*\*Timestamp\*\*: .*$/m, "**Timestamp**: <T>").replace(/^\*\*Question Id\*\*: .*$/m, "**Question Id**: <ID>");

describe("t-question-recommended-option: log decision keeps the choice the agent marked", () => {
  test("a question with one marked choice records it beside its choices, which stay as given", async () => {
    const proj = requirements();
    await decision(proj, ["--options", LABELS.join(",")]);
    expect(field(proj, "DECISION_RECORDED", "Options")).toBe(LABELS.join(","));
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBe("toLowerCase()");
  });

  test("marks in a combined batch row are preserved", async () => {
    const proj = requirements();
    await decision(proj, [
      "--option", "Q1: Trim the name (Recommended)", "--option", "Q1: Keep it as given",
      "--option", "Q2: Refuse it, with a message (recommended)", "--option", "Q2: Save it as Untitled",
    ]);
    const recommended = field(proj, "DECISION_RECORDED", "Recommended");
    expect(recommended).toBe("|Q1: Trim the name|Q2: Refuse it, with a message");
    expect(optionsList(recommended)).toEqual(["Q1: Trim the name", "Q2: Refuse it, with a message"]);
  });

  test("CLI help documents structured recommendations and their scope", async () => {
    const proj = requirements();
    const help = await log(proj, ["decision", "--help"]);
    expect(help).toContain("--recommended-options <positions>");
    expect(help).toContain("comma-separated, one-based positions in the displayed choice order");
    expect(help).toContain("For an ordinary stage question");
  });

  test.each(["0", "1, 2", "3", "deux"])("rejects invalid recommendation positions %s before recording", async (positions) => {
    const proj = requirements();
    const run = await exec([
      process.execPath, DISPATCHER, "engine", "log", "decision", "--stage", STAGE, "--decision", QUESTION,
      "--options", "Standard,Minimal", "--recommended-options", positions, "--project-dir", proj,
    ], { cwd: proj, env: env(proj) });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--recommended-options needs comma-separated positions of offered choices");
    expect(rows(proj, "DECISION_RECORDED")).toHaveLength(0);
  });

  test("choices passed in a file, Windows line endings and all, keep their mark the same way", async () => {
    const proj = requirements();
    const dir = join(seededRecordDir(proj), ".aidlc-engine", "answer-text");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "options.txt"), `${LABELS.join("\r\n")}\r\n`, "utf-8");
    await decision(proj, ["--options-file", ".aidlc-engine/answer-text/options.txt"]);
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBe("toLowerCase()");
  });

  test("a mark that is not at the end of its label, or a label that is only the mark, names no choice", async () => {
    const proj = requirements();
    await decision(proj, ["--options", "(Recommended) toLowerCase(),toLocaleLowerCase() default"]);
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBeNull();
    await decision(proj, ["--options", "(Recommended),toLocaleLowerCase() default"]);
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBeNull();
    expect(field(proj, "DECISION_RECORDED", "Options")).toBe("(Recommended),toLocaleLowerCase() default");
  });

  test("a question with no mark is recorded exactly as before", async () => {
    const proj = requirements();
    await decision(proj, ["--options", "toLowerCase(),toLocaleLowerCase() default"]);
    expect(masked(latest(proj, "DECISION_RECORDED").block)).toBe(masked(TODAYS_UNMARKED_ROW));
  });
});

describe("t-question-recommended-option: a question box keeps the choice it showed as recommended", () => {
  test.each([
    ["Claude Code", claudeBatch],
    ["Codex", codexBatch],
  ] as const)("%s keeps each localized recommendation in a Guide me batch", async (_harness, pick) => {
    const proj = requirements();
    const first = { question: "Q1. Quel niveau de détail ?", labels: ["Un aperçu", "Bref, avec exemples"], answer: "Un aperçu" };
    const second = { question: "Q2. Quel format utiliser ?", labels: ["Tableau", "Liste", "Texte"], answer: "Liste" };
    await decision(proj, ["--option", first.labels[0], "--option", first.labels[1], "--recommended-options", "2"], first.question);
    await decision(proj, ["--options", second.labels.join(","), "--recommended-options", "1,3"], second.question);
    const ids = rows(proj, "DECISION_RECORDED").map(({ block }) => auditBlockField(block, "Question Id"));
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain(null);

    await pick(proj, [first, second]);
    expect(rows(proj, "QUESTION_REPLIED").map(({ block }) => ({
      question: auditBlockField(block, "Question"),
      id: auditBlockField(block, "Question Id"),
      reply: auditBlockField(block, "Reply"),
      recommended: JSON.parse(auditBlockField(block, "Recommended") ?? "null"),
    }))).toEqual([
      { question: first.question, id: ids[0], reply: first.answer, recommended: [first.labels[1]] },
      { question: second.question, id: ids[1], reply: second.answer, recommended: [second.labels[0], second.labels[2]] },
    ]);
  });

  test("a localized Claude picker records the recommendation from its logged option position", async () => {
    const proj = requirements();
    const labels = ["Standard", "Standard avec mémoire", "Minimal"];
    await decision(proj, [
      ...labels.flatMap((label) => ["--option", label]), "--recommended-options", "1",
    ]);
    await claudeBox(proj, labels, labels[0]);
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBe("Standard");
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBe(JSON.stringify(["Standard"]));
    expect(field(proj, "QUESTION_REPLIED", "Reply")).toBe("Standard");
  });

  test("a picker with different choices does not inherit a logged recommendation", async () => {
    const proj = requirements();
    await decision(proj, ["--options", "Standard,Minimal", "--recommended-options", "1"]);
    await claudeBox(proj, ["Minimal", "Custom"], "Minimal");
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBeNull();
  });

  test("a marked label passed by its position records the choice with the mark cut, on the decision and on the box reply", async () => {
    const proj = requirements();
    const labels = ["Standard (Recommended)", "Minimal"];
    await decision(proj, [...labels.flatMap((label) => ["--option", label]), "--recommended-options", "1"]);
    expect(field(proj, "DECISION_RECORDED", "Recommended")).toBe("Standard");
    await claudeBox(proj, labels, labels[0]);
    expect(field(proj, "QUESTION_REPLIED", "Question Id")).not.toBeNull();
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBe(JSON.stringify(["Standard"]));
  });

  test("Claude Code: the reply row names the marked choice beside the box's choices and the pick", async () => {
    const proj = requirements();
    await claudeBox(proj, LABELS, LABELS[1]);
    expect(field(proj, "QUESTION_REPLIED", "Options")).toBe(JSON.stringify(LABELS));
    expect(field(proj, "QUESTION_REPLIED", "Reply")).toBe(LABELS[1]);
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBe(JSON.stringify(["toLowerCase()"]));
  });

  test("Claude Code: a box that lets the person pick several keeps every marked choice", async () => {
    const proj = requirements();
    const labels = ["Unit tests (Recommended)", "Integration tests (Recommended)", "Load tests"];
    await claudeBox(proj, labels, "Unit tests (Recommended), Load tests", true);
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBe(JSON.stringify(["Unit tests", "Integration tests"]));
  });

  test("Codex: the reply row names the marked choice", async () => {
    const proj = requirements();
    await codexBox(proj, LABELS, LABELS[0]);
    expect(field(proj, "QUESTION_REPLIED", "Reply")).toBe(LABELS[0]);
    expect(field(proj, "QUESTION_REPLIED", "Recommended")).toBe(JSON.stringify(["toLowerCase()"]));
  });

  test("a box with no marked choice is recorded as before, with no recommendation", async () => {
    const proj = requirements();
    await claudeBox(proj, ["toLowerCase()", "toLocaleLowerCase() default"], "toLowerCase()");
    const block = latest(proj, "QUESTION_REPLIED").block;
    expect(block).not.toContain("**Recommended**");
    expect(auditBlockField(block, "Options")).toBe(JSON.stringify(["toLowerCase()", "toLocaleLowerCase() default"]));
  });
});

describe("t-question-recommended-option: log answers lists the recommendation, and reads an old record as before", () => {
  const answers = async (proj: string) =>
    JSON.parse((await log(proj, ["answers", "--stage", STAGE])).trim()) as { answered: Array<Record<string, unknown>> };

  test("an answered question with a marked choice lists it beside its choices and the answer", async () => {
    const proj = requirements();
    await decision(proj, ["--options", LABELS.join(",")]);
    await says(proj, "the second one");
    await log(proj, ["answer", "--stage", STAGE, "--details", "toLocaleLowerCase() default"]);
    const [entry] = (await answers(proj)).answered;
    expect(entry.options).toEqual(LABELS);
    expect(entry.recommended).toEqual(["toLowerCase()"]);
    expect(entry.answer).toBe("toLocaleLowerCase() default");
  });

  test("a numbered Guide me batch retains the recommendation for each question after one answer", async () => {
    const proj = requirements();
    await decision(proj, ["--options", "Rapide,Complet,Autre", "--recommended-options", "2"], "Q1. Quel contrôle ?");
    await decision(proj, ["--options", "Liste,Tableau,Autre", "--recommended-options", "1"], "Q2. Quel format ?");
    await says(proj, "Q1: 2, Q2: 1");
    await log(proj, ["answer", "--stage", STAGE, "--details", "Q1: Complet, Q2: Liste"]);
    expect((await answers(proj)).answered.map(({ question, recommended }) => ({ question, recommended }))).toEqual([
      { question: "Q1. Quel contrôle ?", recommended: ["Complet"] },
      { question: "Q2. Quel format ?", recommended: ["Liste"] },
    ]);
  });

  // An earlier release wrote the row, a mark in its choices and no field: it
  // reads exactly as it did, nothing worked out from the labels.
  test("an old record lists exactly what it listed before", async () => {
    const proj = requirements();
    appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: QUESTION, Options: LABELS.join(",") }, proj);
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "toLowerCase()" }, proj);
    const asked = latest(proj, "DECISION_RECORDED").timestamp;
    const answered = latest(proj, "QUESTION_ANSWERED").timestamp;
    expect((await answers(proj)).answered).toEqual([
      { question: QUESTION, options: LABELS, askedAt: asked, answer: "toLowerCase()", answeredAt: answered },
    ]);
  });
});

// The row `log decision` wrote for an unmarked question before this change,
// read from origin/main 17c123ca7663 (timestamp and question id masked).
const TODAYS_UNMARKED_ROW = [
  "",
  "## Decision Recorded",
  "**Timestamp**: <T>",
  "**Event**: DECISION_RECORDED",
  `**Stage**: ${STAGE}`,
  `**Decision**: ${QUESTION}`,
  "**Options**: toLowerCase(),toLocaleLowerCase() default",
  "**Question Id**: <ID>",
  "**Question Type**: stage-question",
  `**Question Chat**: ${SESSION}`,
  "**Question Shows**: sha256:c50a539b072f0e845ef1313ea41f46c67c2267fc9e0aa25de2bdc7d231992b31",
  "",
].join("\n");
