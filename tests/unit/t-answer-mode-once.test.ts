// covers: function:resolveStageAnswerMode, function:latestRecordedAnswerMode,
// function:answerModeFromReply, function:answerModeStageStartedFields,
// function:hasPendingDecision, subcommand:aidlc-utility:intent-create,
// subcommand:aidlc-state:advance, subcommand:aidlc-orchestrate:next,
// subcommand:aidlc-log:decision, subcommand:aidlc-log:answer, audit:STAGE_STARTED
//
// The interaction-mode question ("How would you like to answer them?") is asked
// once per piece of work, at the first stage with questions, and reused by the
// later stages (stage-protocol.md section 3, Step 2). Each reusing stage says in
// one line which way it is answering; its STAGE_STARTED row records the reused
// mode; and a reused mode opens no pending decision, so the Stop hook's
// pending-decision carve-out and the gate-answer pairing read exactly what they
// read before.
//
// The agent reads what the person meant and records the option label; the
// engine reads only that label or its number, never the person's own words. The
// person changes the mode by saying so, and the new choice is recorded the same
// way. There is no flag, setting or switch for it.
//
// Mechanism: in-process for the pure reading, cli for the lifecycle: the REAL
// shipped tools under dist/claude create the intent, log the question and
// answer, advance the stage, and emit the directive.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  answerModeFromReply,
  answerModeStageStartedFields,
  resolveStageAnswerMode,
} from "../../core/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField,
  getField,
  hasPendingDecision,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  runOrchestrateNext,
  seedAidlcMemory,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const MODE_QUESTION = "How would you like to answer the questions?";
const MODE_OPTIONS = "Guide me,I'll edit the file,Chat";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) cleanupTestProject(tempDirs.pop()!);
});

function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" };
}

function run(tool: string, args: string[], proj: string) {
  const result = Bun.spawnSync({
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cmd: [process.execPath, tool, ...args, "--project-dir", proj],
    cwd: proj,
    env: cliEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function project() {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  const created = run(UTILITY, [
    "intent-create", "--scope", "classic", "--arguments", "answer mode fixture", "--label", "answer-mode",
  ], proj);
  expect(created.status, created.stderr).toBe(0);
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  const active = readFileSync(join(intents, "active-intent"), "utf-8").trim();
  return { proj, state: join(intents, active, "aidlc-state.md") };
}

function currentStage(state: string): string {
  return getField(readFileSync(state, "utf-8"), "Current Stage")!.trim();
}

type AnswerMode = { mode: string | null; ask: boolean; reused_from: string | null; notice: string };

// The mode the engine resolved for the stage, after checking the step hands the
// agent only the note made from it: its branch (ask, or reuse) and its notice.
function runStageAnswerMode(proj: string): AnswerMode {
  const next = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: cliEnv() });
  expect(next.status, next.out).toBe(0);
  expect(next.directive?.kind, next.out).toBe("run-stage");
  const step = next.directive as Record<string, unknown>;
  expect("answer_mode" in step, next.out).toBe(false);
  const mode = resolveStageAnswerMode(proj) as AnswerMode;
  const note = String(step.answer_mode_note ?? "");
  expect(note, next.out).toContain(mode.notice);
  expect(note.includes("ask the person once how they want to answer them"), note).toBe(mode.ask);
  return mode;
}

function askModeQuestion(proj: string, stage: string, reply: string, extra: string[] = [], answerOnly: string[] = []): void {
  const asked = run(LOG, ["decision", "--stage", stage, "--decision", MODE_QUESTION, "--options", MODE_OPTIONS, ...extra], proj);
  expect(asked.status, asked.stderr).toBe(0);
  const answered = run(LOG, ["answer", "--stage", stage, "--details", reply, ...extra, ...answerOnly], proj);
  expect(answered.status, answered.stderr).toBe(0);
}

function advance(proj: string, state: string): string {
  const from = currentStage(state);
  const moved = run(STATE, ["advance", from], proj);
  expect(moved.status, moved.stdout + moved.stderr).toBe(0);
  const to = currentStage(state);
  expect(to).not.toBe(from);
  return to;
}

function stageStartedAnswerMode(proj: string, stage: string): string | null {
  const rows = readAuditShardEvents(proj).filter((row) =>
    row.event === "STAGE_STARTED" && auditBlockField(row.block, "Stage") === stage);
  return rows.length === 0 ? null : auditBlockField(rows[rows.length - 1].block, "Answer Mode");
}

function modeQuestionCount(proj: string): number {
  return readAuditShardEvents(proj).filter((row) =>
    row.event === "DECISION_RECORDED" &&
    (auditBlockField(row.block, "Decision") ?? "").startsWith("How would you like to answer")).length;
}

describe("answer mode reading", () => {
  test("only the recorded option label or its number names a mode", () => {
    for (const [reply, mode] of [
      ["Guide me", "guide"], ["guide me", "guide"], ["1. Guide me", "guide"], ["1", "guide"],
      ["I'll edit the file", "file"], ["I\u2019ll edit the file", "file"], ["2", "file"], ["2. I'll edit the file", "file"],
      ["Chat", "chat"], ["3", "chat"], ["\"Chat\"", "chat"], ["3) Chat", "chat"],
      // The person's own words are the agent's to read; the engine never guesses from them.
      ["guide me please", null], ["walk me through them", null], ["let me edit it", null],
      ["1. Chat", null], ["Other", null], ["4", null], ["Q1: A, Q2: C", null], ["", null],
    ] as const) {
      expect(answerModeFromReply(reply), reply).toBe(mode);
    }
  });

  test("with no recorded choice the stage asks, and says the choice carries forward", () => {
    const fresh = resolveStageAnswerMode(null);
    expect(fresh).toEqual({
      mode: null,
      ask: true,
      reused_from: null,
      notice: "Later stages will use this way too. Say any time if you'd rather switch.",
    });
    expect(answerModeStageStartedFields(null)).toEqual({});
  });
});

describe("answer mode across a piece of work", () => {
  test("the first stage asks, the second stage reuses the answer without a pending decision", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    expect(stageStartedAnswerMode(proj, first)).toBeNull();
    expect(runStageAnswerMode(proj)).toMatchObject({ mode: null, ask: true, reused_from: null });

    askModeQuestion(proj, first, "I'll edit the file");
    expect(hasPendingDecision(proj, first, "STAGE_STARTED")).toBe(false);

    const second = advance(proj, state);
    expect(stageStartedAnswerMode(proj, second)).toBe(`file (reused from ${first})`);
    const reused = runStageAnswerMode(proj);
    expect(reused).toEqual({
      mode: "file",
      ask: false,
      reused_from: first,
      notice: "Answering the way you chose earlier: I'll edit the file. Say if you'd rather be guided through them here or chat.",
    });
    expect(reused.notice).not.toContain(first);
    expect(reused.notice).not.toContain("/aidlc");
    // Reuse records the mode on the stage row, never as a question: nothing is
    // open for the Stop hook's pending-decision carve-out to find.
    expect(modeQuestionCount(proj)).toBe(1);
    expect(hasPendingDecision(proj, second, "STAGE_STARTED")).toBe(false);

    const content = run(LOG, ["decision", "--stage", second, "--decision", "Q1-Q3", "--options", "A,B,C"], proj);
    expect(content.status, content.stderr).toBe(0);
    expect(hasPendingDecision(proj, second, "STAGE_STARTED")).toBe(true);
    expect(run(LOG, ["answer", "--stage", second, "--details", "A, C, B"], proj).status).toBe(0);
    expect(hasPendingDecision(proj, second, "STAGE_STARTED")).toBe(false);
    expect(runStageAnswerMode(proj)).toMatchObject({ mode: "file", reused_from: first });
  });

  // A live run on Codex (the second teammate): a build carried on from someone
  // else said "Answering the way you chose earlier: Guide me." to a person who
  // chose nothing; the choice was the first teammate's.
  test("on a build carried on from someone else, the line names who chose; the one who chose hears it as before", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: proj });
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Wes Web"], cwd: proj });
    askModeQuestion(proj, first, "Guide me");
    advance(proj, state);
    // Wes's clone: a decision of his named, then the whole shard is another clone's.
    appendAuditEntry("GATE_APPROVED", { Stage: first, "Git Name": "Wes Web" }, proj);
    const audit = join(dirname(state), "audit");
    const [shard] = readdirSync(audit).filter((name) => name.endsWith(".md"));
    renameSync(join(audit, shard), join(audit, "aidlc-weshost-0123456789ab.md"));
    // Not a Unit's build: main's line, whoever looks.
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Wren Web"], cwd: proj });
    expect(runStageAnswerMode(proj).notice).toBe(
      "Answering the way you chose earlier: Guide me. Say if you'd rather edit the file or chat.",
    );
    // A Unit's build, carried on by Wren from Wes's take.
    const text = readFileSync(state, "utf-8");
    writeFileSync(state, text.replace(/^(- \*\*Project\*\*: .*)$/m, "$1\n- **Unit Build**: checkout-ui"));
    expect(runStageAnswerMode(proj).notice).toBe(
      "Answering the way Wes Web chose for this build: Guide me. Say if you'd rather edit the file or chat.",
    );
    // Wes, who chose, hears it as before.
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Wes Web"], cwd: proj });
    expect(runStageAnswerMode(proj).notice).toBe(
      "Answering the way you chose earlier: Guide me. Say if you'd rather edit the file or chat.",
    );
  });

  // Live runs (Claude Code on Windows Server, Kiro CLI): a teammate told
  // 'Later stages will use this way too' was asked again at her second Unit,
  // a build of its own.
  test("a person's second Unit's build takes the answer from their first build of the same work; a teammate's choice is never theirs", () => {
    const { proj, state: firstState } = project();
    const asBuild = (path: string, unit: string): void => {
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^(- \*\*Project\*\*: .*)$/m,
        `$1\n- **Unit Build**: ${unit}\n- **Home Work**: 8f2c1a34-5b6d-4e7f-9a0b-1c2d3e4f5a6b`));
    };
    Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: proj });
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Bea Web"], cwd: proj });
    asBuild(firstState, "checkout-ui");
    askModeQuestion(proj, currentStage(firstState), "Guide me");
    const created = run(UTILITY, [
      "intent-create", "--scope", "classic", "--arguments", "second unit fixture", "--label", "second-unit",
    ], proj);
    expect(created.status, created.stderr).toBe(0);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const second = join(intents, readFileSync(join(intents, "active-intent"), "utf-8").trim(), "aidlc-state.md");
    expect(second).not.toBe(firstState);
    asBuild(second, "check-page");
    expect(runStageAnswerMode(proj).notice).toBe(
      "Answering the way you chose earlier: Guide me. Say if you'd rather edit the file or chat.",
    );
    // The first build's answer made in another clone, a teammate's: asked again.
    const audit = join(dirname(firstState), "audit");
    const [shard] = readdirSync(audit).filter((name) => name.endsWith(".md"));
    renameSync(join(audit, shard), join(audit, "aidlc-weshost-0123456789ab.md"));
    expect(runStageAnswerMode(proj).ask).toBe(true);
  });

  test("a new choice the person makes later is the one the following stages use", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    askModeQuestion(proj, first, "Guide me");
    const second = advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ mode: "guide", reused_from: first });
    // "let me just chat about these": the agent records the label it understood.
    askModeQuestion(proj, second, "Chat");
    const reused = runStageAnswerMode(proj);
    expect(reused).toMatchObject({ mode: "chat", ask: false, reused_from: second });
    expect(reused.notice).toBe(
      "Answering the way you chose earlier: Chat. Say if you'd rather be guided through them here or edit the file.",
    );
  });

  // The agent reads what the person meant; the tool takes only the option it
  // understood, so a reply in the person's own words never leaves the next
  // stage asking again. The agent records the label in the same turn.
  test("an answer that names no mode goes back to the agent for the option it understood, and that one is reused", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    const asked = run(LOG, ["decision", "--stage", first, "--decision", MODE_QUESTION, "--options", MODE_OPTIONS], proj);
    expect(asked.status, asked.stderr).toBe(0);
    for (const words of ["the first one", "Q1: A, Q2: B"]) {
      const refused = run(LOG, ["answer", "--stage", first, "--details", words], proj);
      expect(refused.status, words).not.toBe(0);
      const line = `${refused.stdout}${refused.stderr}`.split("\n").find((entry) => entry.startsWith("{"));
      expect((JSON.parse(line ?? "{}") as { error?: string }).error)
        .toContain('"Guide me", "I\'ll edit the file" or "Chat", as you read it from their reply');
    }
    const answered = run(LOG, ["answer", "--stage", first, "--details", "Guide me"], proj);
    expect(answered.status, answered.stderr).toBe(0);
    advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: false, mode: "guide", reused_from: first });
  });

  test("the mode question is known by its three options, however the agent worded it", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    const shown = "I've created 3 questions at aidlc/questions.md. How would you like to answer them?";
    for (const decision of [shown, "How do you want to answer the questions?"]) {
      const asked = run(LOG, ["decision", "--stage", first, "--decision", decision, "--options", MODE_OPTIONS], proj);
      expect(asked.status, asked.stderr).toBe(0);
      const answered = run(LOG, ["answer", "--stage", first, "--details", "1"], proj);
      expect(answered.status, answered.stderr).toBe(0);
    }
    advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: false, mode: "guide", reused_from: first });
    // A content question with other options is never read as the mode question.
    const second = currentStage(state);
    expect(run(LOG, ["decision", "--stage", second, "--decision", "How would you like the API to fail?", "--options", "Errors,Codes"], proj).status).toBe(0);
    expect(run(LOG, ["answer", "--stage", second, "--details", "Codes"], proj).status).toBe(0);
  });

  // The engine's own command records the mode question with its kind, so the
  // question is known by that field whatever the agent's wording or options.
  test("a mode question recorded with --question-kind answer-mode is the mode question, worded and offered any way", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    const asked = run(LOG, [
      "decision", "--stage", first, "--decision", "Shall we go through these together?", "--question-kind", "answer-mode",
    ], proj);
    expect(asked.status, asked.stderr).toBe(0);
    const row = readAuditShardEvents(proj).filter((entry) => entry.event === "DECISION_RECORDED").at(-1)!;
    expect(auditBlockField(row.block, "Question Kind")).toBe("answer-mode");
    const answered = run(LOG, ["answer", "--stage", first, "--details", "Guide me"], proj);
    expect(answered.status, answered.stderr).toBe(0);
    advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: false, mode: "guide", reused_from: first });
  });

  test("a content question that starts with the mode question's words is answered like any other", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    const asked = run(LOG, [
      "decision", "--stage", first, "--decision", "How would you like to answer support tickets?", "--options", "Email,Chat form",
    ], proj);
    expect(asked.status, asked.stderr).toBe(0);
    const answered = run(LOG, ["answer", "--stage", first, "--details", "Email"], proj);
    expect(answered.status, answered.stdout + answered.stderr).toBe(0);
    const row = readAuditShardEvents(proj).filter((entry) => entry.event === "QUESTION_ANSWERED").at(-1)!;
    expect(auditBlockField(row.block, "Details")).toBe("Email");
    advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: true, mode: null });
  });

  test("--question-kind takes only its own kinds, and says so", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    const refused = run(LOG, [
      "decision", "--stage", first, "--decision", "Which database?", "--options", "Postgres,SQLite", "--question-kind", "database",
    ], proj);
    expect(refused.status).not.toBe(0);
    const line = `${refused.stdout}\n${refused.stderr}`.split("\n").find((entry) => entry.startsWith("{"));
    const message = String((JSON.parse(line ?? "{}") as { error?: string }).error ?? "");
    expect(message).toContain('--question-kind "database"');
    expect(message).toContain('"answer-mode"');
    expect(message).toContain('"learnings-note"');
    expect(readAuditShardEvents(proj).some((entry) => entry.event === "DECISION_RECORDED")).toBe(false);
  });

  test("an isolated --single answer never sets the main workflow's mode", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    askModeQuestion(proj, first, "Chat", ["--single"]);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: true, mode: null });
  });
});

// "Use your recommendations": never offered, recorded only when the person's
// own words leave the questions to the agent for the later stages too. Later
// stages read it and the step tells the agent to choose for them; it is the
// person's own, so a teammate's never answers for them and a teammate's later
// choice never ends it.
const CHOOSE_FOR_ME_STAGE_LINE = "As you asked, I chose the recommended answers for <Stage>'s <N> questions: " +
  "<question: choice; ...>. Say if you want any of them changed, or if you'd rather answer them yourself.";
const CHOOSE_FOR_ME_SOME_LINE = "As you asked, I chose the recommended answers for <N> of <Stage>'s questions: " +
  "<question: choice; ...>. Say if you want any of them changed, or if you'd rather answer them yourself.";

// This clone's shard of the record, renamed to another clone's, and back.
function shardOf(state: string): string {
  const audit = join(dirname(state), "audit");
  const [shard] = readdirSync(audit).filter((name) => name.endsWith(".md"));
  return join(audit, shard);
}

describe("Use your recommendations", () => {
  test("the label reads as its way; its number does not, and a numbered reply names only the three offered", () => {
    expect(answerModeFromReply("Use your recommendations")).toBe("recommended");
    expect(answerModeFromReply("use your recommendations")).toBe("recommended");
    expect(answerModeFromReply("4")).toBeNull();
    expect(answerModeFromReply("1. Use your recommendations")).toBeNull();
    expect(answerModeFromReply("3")).toBe("chat");
  });

  test("recorded once, later stages choose for them: the step says so, with both lines, and the start row records it", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    askModeQuestion(proj, first, "Use your recommendations", [], ["--later-stages"]);
    const second = advance(proj, state);
    const next = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: cliEnv() });
    expect(next.status, next.out).toBe(0);
    const note = String((next.directive as Record<string, unknown>).answer_mode_note ?? "");
    expect(note).toContain("choosing for them");
    expect(note).toContain("--on-instruction`, with no --message");
    expect(note).toContain(CHOOSE_FOR_ME_STAGE_LINE);
    expect(note).toContain(CHOOSE_FOR_ME_SOME_LINE);
    expect(note).not.toContain("ask the person once how they want to answer them");
    expect(resolveStageAnswerMode(proj)).toMatchObject({ mode: "recommended", ask: false, reused_from: first });
    expect(stageStartedAnswerMode(proj, second)).toBe(`recommended (reused from ${first})`);
    expect(modeQuestionCount(proj)).toBe(1);
  });

  // A live run: words that leave only this stage to the agent had no place in
  // the note at the mode question, and the agent passed "Use your
  // recommendations".
  test("at the mode question the step gives words that leave only this stage a place: one of the three, nothing more", () => {
    const { proj } = project();
    const next = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: cliEnv() });
    expect(next.status, next.out).toBe(0);
    const note = String((next.directive as Record<string, unknown>).answer_mode_note ?? "");
    expect(note).toContain("ask the person once how they want to answer them");
    expect(note).toContain('"Use your recommendations" with --later-stages');
    expect(note).toContain("and for only this stage one of the three, each with --on-instruction --message <id>");
  });

  test("their own Use your recommendations holds when a teammate's clone records another way after it", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: proj });
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Bea Web"], cwd: proj });
    askModeQuestion(proj, first, "Use your recommendations", [], ["--later-stages"]);
    const own = shardOf(state);
    const held = join(dirname(own), "aidlc-beahold-0123456789ab.md");
    renameSync(own, held);
    Bun.sleepSync(1100);
    // Wes's clone, a second later: his rows, his name, Guide me.
    appendAuditEntry("GATE_APPROVED", { Stage: first, "Git Name": "Wes Web" }, proj);
    askModeQuestion(proj, first, "Guide me");
    // Wes's rows went into a fresh shard of this clone's name: that file becomes his clone's.
    renameSync(own, join(dirname(own), "aidlc-weshost-0123456789ab.md"));
    renameSync(held, own);
    expect(resolveStageAnswerMode(proj)).toMatchObject({ mode: "recommended", ask: false });
  });

  test("a teammate's Use your recommendations never answers for this person: the stage asks them", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: proj });
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Wes Web"], cwd: proj });
    appendAuditEntry("GATE_APPROVED", { Stage: first, "Git Name": "Wes Web" }, proj);
    askModeQuestion(proj, first, "Use your recommendations", [], ["--later-stages"]);
    renameSync(shardOf(state), join(dirname(shardOf(state)), "aidlc-weshost-0123456789ab.md"));
    Bun.spawnSync({ cmd: ["git", "config", "user.name", "Wren Web"], cwd: proj });
    expect(resolveStageAnswerMode(proj)).toMatchObject({ mode: null, ask: true });
  });

  test("a mode question recorded before Question Kind existed is still known by its three offered ways", () => {
    const { proj, state } = project();
    const first = currentStage(state);
    askModeQuestion(proj, first, "Chat");
    advance(proj, state);
    expect(runStageAnswerMode(proj)).toMatchObject({ ask: false, mode: "chat", reused_from: first });
  });
});
