// covers: function:isNonAnswer, function:stripRecommendedDecorator, function:formatReceivedReply
// covers: function:exactOptionPick, function:personsGateReply
// covers: function:changeRequestWords, function:markProtectedQuestionReplied
// covers: function:stageRevisionCycles, function:ACCEPT_AS_IS_REVISION_CYCLES, function:addRevisionCycle
// covers: function:recordProtectedHumanResponse, function:requireProtectedResponse
// covers: function:consumeSharedDirectiveAsk, function:recordGuardRecoveryChoice
// covers: function:openDecisionBlock, function:PROTECTED_RESPONSE_WORDS_MAX_CHARS
// covers: function:offeredChoice, function:offeredChoiceLabel
// covers: audit:QUESTION_REPLIED, file:hooks/aidlc-record-human-turn.ts
//
// The person drives (tools for determinism, the model for knowledge, the human
// for judgement). The agent reads the person's reply and records the choice
// they made; the engine keeps their exact words on the receipt and never reads
// meaning into them. What stays a tool's job is exact: that a person replied
// since the last decision, their words verbatim, and, at the engine's own
// checkpoint and recovery questions, a reply that is exactly one of the choices
// the engine handed, which is recorded as their pick. At a stage gate the
// choice is the agent's reading, recorded as it passed it. These cases protect
// that split at a stage gate, the summary confirmation, a protected checkpoint
// question, and a recovery ask. What the person says after a bare Request
// changes at the summary answers "What should change?", on its own row behind
// that change request, never on the confirmation that follows.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  resetAidlcEnv,
  seedAidlcMemory,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import {
  ACCEPT_AS_IS_REVISION_CYCLES,
  type ActiveDirectiveGuardRemedy,
  auditBlockField,
  changeRequestWords,
  consumeSharedDirectiveAsk,
  formatReceivedReply,
  GUARD_RECOVERY_ASK_TYPE,
  guardRecoveryFeedbackStatus,
  isNonAnswer,
  mintProtectedQuestion,
  offeredChoice,
  openDecisionBlock,
  PROTECTED_RESPONSE_WORDS_MAX_CHARS,
  protectedTargetDigest,
  readAuditShardEvents,
  readProtectedQuestion,
  readProtectedResponse,
  recordGuardRecoveryChoice,
  requireProtectedResponse,
  stageRevisionCycles,
  stateDigest,
  stripRecommendedDecorator,
  turnEndIsOpen,
  engineTouchMarkerPath,
  humanTurnMarkerPath,
  writeActiveDirectiveMarker,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { exactOptionPick } from "../../dist/claude/.claude/tools/aidlc-reply-reader.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { aidlcToolInvocation } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";
import { recordProtectedHumanResponse } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995000-7a11-7000-8000-00000000f00d";
const OTHER_SESSION = "01995000-7a11-7000-8000-00000000beef";

function run(tool: string, args: string[], extra: Record<string, string> = {}): { rc: number; out: string } {
  const env: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_SKIP_ARTIFACT_GUARD: "1",
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: SESSION,
    ...extra,
  };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  const r = spawnSync(BUN, [tool, ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const state = (proj: string, args: string[]) =>
  run(STATE, [...args, "--project-dir", proj], { AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" });
const log = (proj: string, args: string[]) => run(LOG, [...args, "--project-dir", proj]);
const events = (proj: string, name: string) => readAuditShardEvents(proj).filter((row) => row.event === name);

function report(proj: string, args: string[]): { kind: string; message?: string } {
  const r = run(ORCHESTRATE, ["report", ...args, "--project-dir", proj]);
  const line = r.out.split("\n").find((entry) => entry.startsWith("{"));
  expect(line, r.out).toBeDefined();
  return JSON.parse(line as string) as { kind: string; message?: string };
}

// What the person types, through the real UserPromptSubmit route every harness uses.
function says(proj: string, prompt: string, session = SESSION): void {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_PROJECT_DIR: proj,
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: session,
  };
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
    env,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, result.stderr).toBe(0);
}

// What the person picks in the harness's picker, as a PostToolUse answer.
function picks(proj: string, label: string, options = ["Approve", "Request Changes"], question = "Approve this stage?"): void {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_PROJECT_DIR: proj,
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: SESSION,
  };
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION,
      tool_input: { questions: [{ question, options: options.map((option) => ({ label: option })) }] },
      tool_response: { answers: { [question]: label } },
    }),
    env,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, result.stderr).toBe(0);
}

// Claude Code's PostToolUse for its question box in the whole shape the host
// hands it (the box's questions and annotations beside its answers); returns
// what the hook hands the agent.
function claudeBox(proj: string, answers: Record<string, string>, extra: Record<string, unknown> = {}): string {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_PROJECT_DIR: proj,
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: SESSION,
  };
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  const questions = [{
    question: "Approve this stage?", header: "Approval", multiSelect: false,
    options: [{ label: "Approve", description: "" }, { label: "Request Changes", description: "" }],
  }];
  const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION,
      tool_input: { questions }, tool_response: { questions, answers, annotations: {}, ...extra },
    }),
    env,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

const keptMessages = (proj: string): string[] => {
  const dir = join(proj, "aidlc", ".aidlc-engine", "sessions", "messages");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("an exact pick is syntax, and only syntax", () => {
  const PLAN = ["Approve Plan", "Request Changes", "I'll edit the files"];
  test.each([
    ["1", 0], ["2", 1], ["3", 2], ["(2)", 1], ["option 2", 1],
    ["approve plan", 0], ["Approve Plan (Recommended)", 0], ["**Request Changes**", 1],
    ["\"I'll edit the files\"", 2], ["1. Approve Plan", 0], ["Approve Plan.", 0],
    // A letter before the label is a prefix: the label is the pick.
    ["A) Approve Plan", 0], ["b) Request Changes", 1], ["C. I'll edit the files", 2],
  ] as const)("%s picks option %i", (reply, index) => {
    expect(exactOptionPick(reply, PLAN)).toBe(index);
  });

  // A lone letter is a pick only where the question showed letters: the
  // questions file's own answer line. Chat shows a picker or numbers, so there
  // it is the person's words, and the agent reads them.
  test.each([
    ["b", 1], ["B.", 1], ["A", 0], ["A)", 0], ["a)", 0], ["(b)", 1], ["option c", 2],
  ] as const)("%s picks option %i on the lettered file line, and nothing in chat", (reply, index) => {
    expect(exactOptionPick(reply, PLAN, true)).toBe(index);
    expect(exactOptionPick(reply, PLAN)).toBeNull();
  });

  test.each([
    "4", "2. Approve Plan", "a) Request Changes", "d", "approve", "aprove plan", "looks good", "the first one", "go with 2",
    "approve plan, but rename the handler", "", "   ",
  ])("%s is not an exact pick: the agent reads it", (reply) => {
    expect(exactOptionPick(reply, PLAN)).toBeNull();
    expect(exactOptionPick(reply, PLAN, true)).toBeNull();
  });

  test("the primitives it owns keep their contracts", () => {
    // No host hands the hook dismissal text (measured on Claude Code and Codex,
    // 2026-10-12): a reply with words in it is the person's, whatever the words.
    for (const words of ["Cancelled", "cancel", "abort", "dismissed", "timed out", "no answer", "cancel the standing order"]) {
      expect(isNonAnswer(words), words).toBe(false);
    }
    for (const blank of ["", "   ", "\n\t", null, undefined]) expect(isNonAnswer(blank)).toBe(true);
    expect(stripRecommendedDecorator("Approve (Recommended)")).toBe("Approve");
    expect(formatReceivedReply("  a\n b ")).toBe('"a b"');
    expect(changeRequestWords("2\nrename the handler\nRequest Changes")).toBe("2 rename the handler Request Changes");
  });
});

// #4065: in a workflow in another language the agent shows the options
// translated, and the person answers with the number or the label as shown.
// The number names the option the question offered there, the English label
// still does, and a reply that names no option, or two, is asked about again.
describe("a choice named in any language, by its number as shown", () => {
  const SUMMARY = ["Looks correct", "Request changes"];
  test.each([
    // English, as before.
    ["Looks correct", "Looks correct", ""], ["looks correct.", "Looks correct", ""],
    ["Request changes: rename the handler", "Request changes", "rename the handler"],
    ["1. Looks correct", "Looks correct", ""], ["2", "Request changes", ""],
    // A number with the same option's English label is that option.
    ["2. Request changes", "Request changes", ""], ["2) Request changes: rename it", "Request changes", "rename it"],
    ["**1. Looks correct (Recommended)**", "Looks correct", ""], ["1 Looks correct", "Looks correct", ""],
    // The number alone, or with a stop or a bracket, in any language.
    ["1", "Looks correct", ""], ["1.", "Looks correct", ""], ["(2)", "Request changes", ""], ["2)", "Request changes", ""],
    // Full-width, as a number is typed in Chinese or Japanese.
    ["1。", "Looks correct", ""], ["（2）", "Request changes", ""], ["１", "Looks correct", ""],
    // A number then a colon: what follows is what to change, or the same option's English label first.
    ["2: renomear o handler", "Request changes", "renomear o handler"],
    ["2：ハンドラー名を変更", "Request changes", "ハンドラー名を変更"],
    ["2: Request changes", "Request changes", ""], ["2: Request changes: rename it", "Request changes", "rename it"],
  ] as const)("%s names %s", (details, choice, rest) => {
    expect(offeredChoice(details, SUMMARY)).toEqual({ choice, rest });
  });

  test.each([
    // The label alone, translated: the agent reads it and passes the label or the number.
    "Está correto", "問題ありません", "Resumo confirmado pelo usuário",
    // A number the question did not offer, or one followed by the other option's label.
    "0", "3", "12 tests fail", "2. Looks correct", "1) Request changes: rename", "1: Request changes",
    // Any other words after the number are not read, whatever their language: the
    // agent reads the reply and passes "1", or "2: <what to change>".
    "1. Está correto", "1。問題ありません", "1) Sieht korrekt aus", "1. Solicitar alterações", "1. Changes requested",
    "2. Solicitar alterações", "2. Solicitar alterações: renomear o handler", "2. 修正を依頼：ハンドラー名を変更",
    "1 test fails", "1 or 2", "1 ?", "1 - no, request changes",
    // Only the number is read: no word before it.
    "option 1", "opção 1",
    // Letters were never shown in chat.
    "A. Está correto", "", "   ",
  ])("%s names no choice: the agent reads it, or asks them which they meant", (details) => {
    expect(offeredChoice(details, SUMMARY)).toBeNull();
  });

  test("the same reply is decided the same in every language", () => {
    const gate = ["Approve", "Request Changes"];
    expect(offeredChoice("1. Changes requested", gate)).toBeNull();
    expect(offeredChoice("1. Solicitar alterações", gate)).toBeNull();
    expect(offeredChoice("option 1", gate)).toBeNull();
    expect(offeredChoice("opção 1", gate)).toBeNull();
  });

  test("the order is the question's own: the same number names what that question shows there", () => {
    expect(offeredChoice("1", ["Approve", "Request Changes"])?.choice).toBe("Approve");
    expect(offeredChoice("2: renomear", ["Approve", "Request Changes"])).toEqual({ choice: "Request Changes", rest: "renomear" });
    expect(offeredChoice("3.", ["Approve Plan", "Request Changes", "I'll edit the files"])?.choice)
      .toBe("I'll edit the files");
    // A label the conductor may name alone still has to be the option its number shows.
    const plan = ["Approve Plan", "Request Changes", "I'll edit the files"];
    const grouped = ["Approve all", "Request Changes", "I'll edit the files"];
    const every = [...plan, ...grouped, "Review the plan"];
    expect(offeredChoice("Approve Plan", grouped, every)?.choice).toBe("Approve Plan");
    expect(offeredChoice("2. Approve Plan", grouped, every)).toBeNull();
    expect(offeredChoice("2. Approve all", plan, every)).toBeNull();
    expect(offeredChoice("3. Review the plan", plan, every)).toBeNull();
  });
});

describe("the stage gate records the choice the agent read, with the person's words", () => {
  let proj: string;
  let slug: string;

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    slug = state(proj, ["get", "Current Stage"]).out.trim();
    state(proj, ["checkbox", `${slug}=in-progress`]);
    state(proj, ["gate-start", slug]);
  });
  afterEach(() => cleanupTestProject(proj));

  // A decision the person has not made goes back to the agent as its next
  // step: never raw JSON for the person, nothing recorded, the question open.
  function stillOpen(refuse: () => { kind: string; message?: string }): { kind: string; message?: string } {
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const refused = refuse();
    expect(refused.kind, JSON.stringify(refused)).toBe("print");
    expect(refused.message).toContain(`The question for "${slug}" is still open.`);
    expect(refused.message).toContain("never answer it for the person");
    expect(refused.message).not.toContain('"error":');
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
    return refused;
  }

  // #4065: an approval typed in the person's language, by its translated label
  // or its number, approves; the agent reports the choice it read.
  test.each([
    ["Aprovar", "Approve"], ["1", "Approve"], ["1. Aprovar", "1. Aprovar"], ["承認します", "Approve"], ["Approve", "Approve"],
  ])("%s at the gate approves, with their words on the record", (words, userInput) => {
    says(proj, words);
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", userInput]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe(words);
  });

  test("an approval with an instruction is recorded once, with their words, and no second question", () => {
    says(proj, "looks fine but rename the handler");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "User Input")).toBe("Approve");
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("looks fine but rename the handler");
  });

  // From live runs at a stage gate, where the person was asked again. A Codex
  // CLI approval that also asks for the next step was refused as "approved and
  // asked for a change"; the skip it asks for is the agent's next command. A
  // Claude Code CLI approval at Reverse Engineering was refused as not matching
  // an offered choice, and the person had to type "Approve". On Copilot, "move
  // on" was read as Request Changes, and "keep going" and "next" as unclear;
  // in VS Code Copilot, "fix" (a noun) made an approval a change request.
  test.each([
    "approve, and skip the deployment stuff, there is nothing to deploy for this fix",
    "ok that makes sense, approve",
    "move on",
    "keep going",
    "next",
    "ok, approve the date fix, then set up the CSV export one as its own separate work",
  ])("%s records the approval with their words and asks nothing again", (words) => {
    expect(exactOptionPick(words, ["Approve", "Request Changes"])).toBeNull();
    says(proj, words);
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(JSON.stringify(done)).not.toContain("nothing was recorded");
    expect(JSON.stringify(done)).not.toContain("asked for a change in the same reply");
    expect(JSON.stringify(done)).not.toContain("did not match an offered choice");
    expect(JSON.stringify(done)).not.toContain("picked Request Changes");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe(words);
    expect(events(proj, "GATE_REJECTED")).toHaveLength(0);
  });

  // From a live Kiro CLI run: at an open stage gate the person typed only a
  // command to AIDLC, the agent took it for an approval, and the gate was
  // approved with no words of theirs. A command is no reply to the gate: the
  // agent carries it out, and the gate waits for the person's reply.
  test("a turn that is only \"/aidlc --scope mvp\" is no reply: the approval is refused until the person replies", () => {
    says(proj, "/aidlc --scope mvp");
    const turn = events(proj, "HUMAN_TURN").at(-1);
    expect(auditBlockField(turn?.block ?? "", "Reply")).toBe("command");
    const refused = stillOpen(() => report(proj, ["--stage", slug, "--result", "approved", "--user-input", "approve"]));
    expect(refused.message).toContain("a command to AIDLC, not a reply to this question: carry out the command");
    expect(events(proj, "GATE_APPROVED")).toHaveLength(0);

    says(proj, "approve");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("approve");
  });

  // Words typed after the entry are the person's reply when nothing in them is
  // a command: "/aidlc approve" approves the first time, with their words.
  test.each([
    ["/aidlc approve", "approve"],
    ["$aidlc ok that makes sense, approve", "ok that makes sense, approve"],
  ])("%s is a reply: the approval records it the first time", (typed, kept) => {
    says(proj, typed);
    expect(auditBlockField(events(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Reply")).toBeNull();
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(auditBlockField(events(proj, "GATE_APPROVED")[0].block, "Person Reply")).toBe(kept);
  });

  // At an open stage gate, "/aidlc approve" reaches next as words: they are
  // read as the gate's answer first, never asked about as new work.
  test("/aidlc approve at an open gate is its answer, with no new-work question", () => {
    says(proj, "/aidlc approve");
    // This engine's own option rides ahead of their words, as every caller
    // builds it: after their words it is a word of their request.
    const r = run(ORCHESTRATE, ["next", "--project-dir", proj, "approve"]);
    const line = r.out.split("\n").find((entry) => entry.startsWith("{"));
    expect(line, r.out).toBeDefined();
    const read = JSON.parse(line as string) as { kind: string; message?: string; ask_type?: string };
    expect(read.kind, r.out).toBe("print");
    expect(read.ask_type).toBeUndefined();
    expect(read.message).toContain(`report --stage ${slug} --result approved --user-input "Approve"`);
    expect(read.message).not.toContain("Work is already in progress");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(auditBlockField(events(proj, "GATE_APPROVED")[0].block, "Person Reply")).toBe("approve");
  });

  // Only AIDLC's own commands are commands: a reply that starts with a path is
  // the person's words.
  test("a reply that starts with a slash path is a reply, kept as their words", () => {
    const words = "/api/users should return 404 there, otherwise approve";
    says(proj, words);
    expect(auditBlockField(events(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Reply")).toBeNull();
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(auditBlockField(events(proj, "GATE_APPROVED")[0].block, "Person Reply")).toBe(words);
  });

  // From a live Claude Code run: a request the person made at the gate got the
  // approval question back with no answer. Answering it is the agent's; the
  // engine keeps the turn and the words, decides nothing, and asks nothing.
  test("a request at the gate is kept as their words; nothing is decided and nothing is asked", () => {
    const words = "also read brief.pdf again and tell me the out-of-scope list";
    const turns = events(proj, "HUMAN_TURN").length;
    const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: words }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/approv|request changes/i);
    expect(events(proj, "HUMAN_TURN")).toHaveLength(turns + 1);
    expect(auditBlockField(events(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Reply")).toBeNull();
    const kept = readFileSync(join(seededRecordDir(proj), ".aidlc-engine", "gate-words", `${SESSION}.json`), "utf-8");
    expect(kept).toContain(words);
    expect(events(proj, "GATE_APPROVED")).toHaveLength(0);
    expect(events(proj, "GATE_REJECTED")).toHaveLength(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${slug}`);
  });

  // Kiro IDE's prompt hook carries no text: that turn is still a reply.
  test("a turn with no text is a reply, as before", () => {
    says(proj, "");
    expect(auditBlockField(events(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Reply")).toBeNull();
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(events(proj, "GATE_APPROVED")).toHaveLength(1);
  });

  test("the receipt carries the person's words, never the agent's text", () => {
    says(proj, "lgtm");
    report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve, the person said so"]);
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("lgtm");
  });

  test("approve, a change, and stop for today: recorded, and the workflow parks", () => {
    says(proj, "approve, rename the handler, and let's stop for today");
    const parked = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve", "--park"]);
    expect(parked.kind, JSON.stringify(parked)).toBe("parked");
    expect((parked as { narration?: string }).narration).toMatch(
      /^Approved, and paused at [^\n]+ with everything saved\. Pick it back up any time here, or with \/aidlc --resume in a new chat\.$/,
    );
    expect(events(proj, "GATE_APPROVED")).toHaveLength(1);
    expect(events(proj, "WORKFLOW_PARKED")).toHaveLength(1);
  });

  // The agent read "2" against the list it showed (its own question beside the
  // gate, say): its approval stands, and the record keeps "2" beside it.
  test.each(["2", "b) Request Changes"])("the agent's approval on %s is recorded, with their words beside it", (typed) => {
    says(proj, typed);
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "User Input")).toBe("Approve");
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe(typed);
  });

  // The gate is shown as a picker or as numbered options, never with letters:
  // a lone letter typed there is the person's words. The agent reads them (it
  // may well read "B" as the second option); no tool takes the letter as a
  // pick by position and holds it against the agent's reading.
  test("a lone letter at the gate is their words, not a pick: the approval the agent read stands", () => {
    says(proj, "B");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(JSON.stringify(done)).not.toContain("picked Request Changes");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("B");
  });

  test("a lone letter at the gate is their words, not a pick: the rejection the agent read stands", () => {
    says(proj, "a");
    const revised = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes", "--reason", "x"]);
    expect(revised.kind, JSON.stringify(revised)).toBe("print");
    expect(JSON.stringify(revised)).not.toContain("picked Approve");
    expect(events(proj, "GATE_REJECTED")).toHaveLength(1);
  });

  test("a pick in the question box is their words on the record, beside the choice the agent reported", () => {
    picks(proj, "Request Changes");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("Request Changes");
  });

  // With Claude Code's question auto-continue timeout on, a box the person left
  // unanswered closes by itself and the agent is told to go on by its own
  // judgment. Nobody answered it, so it is no reply of theirs to approve on.
  test("a Claude Code box that ran out answers nothing: the approval waits for the person's own reply", () => {
    const turns = events(proj, "HUMAN_TURN").length;
    const kept = keptMessages(proj).length;
    const handed = claudeBox(proj, {}, { afkTimeoutMs: 60000 });
    expect(events(proj, "QUESTION_UNANSWERED")).toHaveLength(1);
    expect(events(proj, "HUMAN_TURN")).toHaveLength(turns);
    expect(keptMessages(proj)).toHaveLength(kept);
    expect(handed).toContain("The question box closed with no answer, so nothing was answered or recorded.");
    expect(handed).toContain("1. Approve");
    stillOpen(() => report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]));
    expect(events(proj, "GATE_APPROVED")).toHaveLength(0);
    says(proj, "Approve");
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    const approved = events(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0].block, "Person Reply")).toBe("Approve");
  });

  test("a Claude Code box answered in its whole shape is the person's pick", () => {
    claudeBox(proj, { "Approve this stage?": "Approve" });
    expect(events(proj, "QUESTION_UNANSWERED")).toHaveLength(0);
    const done = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(auditBlockField(events(proj, "GATE_APPROVED")[0].block, "Person Reply")).toBe("Approve");
  });

  test("an Approve picked in some other picker is not the gate's pick", () => {
    picks(proj, "Approve", ["Approve", "Skip"], "Use the cache for this run?");
    says(proj, "rename the handler");
    const revised = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes"]);
    expect(revised.kind, JSON.stringify(revised)).toBe("print");
    expect(events(proj, "GATE_REJECTED")).toHaveLength(1);
  });

  // Change requests at the stage's gate, as the reject path records
  // them, each followed by the revised gate shown again.
  function changesRequested(stage: string, times: number, fields: Record<string, string> = {}): void {
    for (let i = 0; i < times; i++) {
      appendAuditEntry("GATE_REJECTED", { Stage: stage, Feedback: `change ${i + 1}`, ...fields }, proj);
      appendAuditEntry("STAGE_AWAITING_APPROVAL", { Stage: stage }, proj);
    }
  }

  test("once Accept as-is is on offer, the approval the agent read from a typed 3 is the one recorded", () => {
    changesRequested(slug, 3);
    says(proj, "3");
    expect(report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Accept as-is"]).kind).toBe("done");
    const approved = events(proj, "GATE_APPROVED")[0].block;
    expect(auditBlockField(approved, "User Input")).toBe("Accept as-is");
    expect(auditBlockField(approved, "Person Reply")).toBe("3");
  });

  // The count the status line shows is this stage's own change requests since
  // it was last approved or freshly reopened; the state file's Revision Count
  // runs across the workflow.
  test("the revision count is this stage's own change requests since its last approval or fresh reopen", () => {
    const count = () => stageRevisionCycles(readAuditShardEvents(proj), slug);
    changesRequested("intent-capture", 3);
    expect(state(proj, ["set", "Revision Count=3"]).rc).toBe(0);
    expect(count()).toBe(0);
    changesRequested(slug, ACCEPT_AS_IS_REVISION_CYCLES);
    expect(count()).toBe(ACCEPT_AS_IS_REVISION_CYCLES);
    appendAuditEntry("GATE_APPROVED", { Stage: slug, "User Input": "Approve" }, proj);
    expect(count()).toBe(0);
    changesRequested(slug, 1, { Reopen: "jump" });
    changesRequested(slug, 2);
    expect(count()).toBe(2);
  });

  // The conductor offers Accept as-is from the gate reply, never from its own
  // count in the chat, so the offer survives a park and a new chat.
  test("the gate reply carries this stage's change-request count, and a park keeps it", () => {
    type GateReply = { kind: string; revision_cycle?: number; accept_as_is?: string };
    const shown: GateReply[] = [];
    for (let i = 0; i < 2; i++) {
      says(proj, `tighten section ${i + 1}`);
      const rejected = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes", "--reason", "tighten it"]);
      expect(rejected.kind, JSON.stringify(rejected)).toBe("print");
      shown.push(report(proj, ["--stage", slug, "--result", "revised"]) as GateReply);
    }
    expect(shown.map((r) => [r.kind, r.revision_cycle, r.accept_as_is])).toEqual([
      ["print", 1, undefined],
      ["print", 2, "next-revision"],
    ]);

    says(proj, "tighten it once more, then let's stop for today");
    const third = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes", "--reason", "tighten it"]);
    expect(third.kind, JSON.stringify(third)).toBe("print");
    expect(state(proj, ["park"]).rc).toBe(0);
    expect(events(proj, "WORKFLOW_PARKED")).toHaveLength(1);

    // A new chat picks the revision up: the gate shown again still counts three.
    const resumed = run(ORCHESTRATE, ["next", "--resume", "--project-dir", proj], { AIDLC_SESSION_OVERRIDE: OTHER_SESSION });
    expect(resumed.rc, resumed.out).toBe(0);
    const again = JSON.parse(
      run(ORCHESTRATE, ["report", "--stage", slug, "--result", "revised", "--project-dir", proj], {
        AIDLC_SESSION_OVERRIDE: OTHER_SESSION,
      }).out.split("\n").find((line) => line.startsWith("{")) as string,
    ) as GateReply;
    expect([again.kind, again.revision_cycle, again.accept_as_is]).toEqual(["print", 3, "offered"]);
  });

  // The gate is where people stop: the step `next` shows it again with, in a
  // new chat or after a park at the open gate, carries the count too.
  test("the gate shown again in a new chat, or after a park at the open gate, carries the count", () => {
    type GateStep = { kind: string; gate_only?: boolean; revision_cycle?: number; accept_as_is?: string };
    seedAidlcMemory(proj);
    for (let i = 0; i < 3; i++) {
      says(proj, `tighten section ${i + 1}`);
      report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes", "--reason", "tighten it"]);
      expect(report(proj, ["--stage", slug, "--result", "revised"]).kind).toBe("print");
    }
    const shownAgain = (args: string[]): GateStep => {
      const r = run(ORCHESTRATE, [...args, "--project-dir", proj], { AIDLC_SESSION_OVERRIDE: OTHER_SESSION });
      expect(r.rc, r.out).toBe(0);
      const step = JSON.parse(r.out.split("\n").find((line) => line.startsWith("{")) as string) as GateStep;
      return { kind: step.kind, gate_only: step.gate_only, revision_cycle: step.revision_cycle, accept_as_is: step.accept_as_is };
    };
    const offered = { kind: "run-stage", gate_only: true, revision_cycle: 3, accept_as_is: "offered" };

    expect(shownAgain(["next"])).toEqual(offered);

    says(proj, "let me think about it, stop for today");
    expect(state(proj, ["park"]).rc).toBe(0);
    expect(state(proj, ["unpark"]).rc).toBe(0);
    expect(shownAgain(["next", "--resume"])).toEqual(offered);
  });

  test("a gate shown with no change request on record carries no count", () => {
    const opened = report(proj, ["--stage", slug, "--result", "awaiting-approval"]) as Record<string, unknown>;
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
    expect("revision_cycle" in opened).toBe(false);
    expect("accept_as_is" in opened).toBe(false);
  });

  // A misread shows on the record, where the person's correction starts from:
  // their word as the feedback, the agent's own account beside it.
  test("a rejection the agent reports on \"Approve\" is recorded with their word as the feedback", () => {
    says(proj, "Approve");
    const revised = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes", "--reason", "x"]);
    expect(revised.kind, JSON.stringify(revised)).toBe("print");
    const rejected = events(proj, "GATE_REJECTED");
    expect(rejected).toHaveLength(1);
    expect(auditBlockField(rejected[0].block, "Feedback")).toBe("Approve");
    expect(auditBlockField(rejected[0].block, "Conductor Summary")).toBe("x");
  });

  test("a reply they then talked past is theirs too: the approval the agent read stands", () => {
    says(proj, "2");
    says(proj, "actually it is fine, go ahead");
    expect(report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]).kind).toBe("done");
  });

  test("a change request takes every word they said as the feedback, the pick included", () => {
    says(proj, "Request Changes");
    says(proj, "rename the handler");
    const revised = report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes"]);
    expect(revised.kind, JSON.stringify(revised)).toBe("print");
    expect(auditBlockField(events(proj, "GATE_REJECTED")[0].block, "Feedback")).toBe("Request Changes\\nrename the handler");
  });

  test("nothing is decided without a reply from the person since the last decision", () => {
    const refused = stillOpen(() => report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]));
    expect(refused.message).toContain("no new human reply");
    expect(events(proj, "GATE_APPROVED")).toHaveLength(0);
  });

  test("their reply is on record and the agent named no choice: the step is to report it, not to ask again", () => {
    says(proj, "looks fine");
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const refused = report(proj, ["--stage", slug, "--result", "approved"]);
    expect(refused.kind, JSON.stringify(refused)).toBe("print");
    expect(refused.message).toContain("without asking them again");
    expect(refused.message).not.toContain("is still open");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
    expect(turnEndIsOpen(proj)).toBe(false);
    expect(events(proj, "GATE_APPROVED")).toHaveLength(0);
  });

  test("a refusal that is not about their decision still stops, in plain words", () => {
    says(proj, "Approve");
    expect(state(proj, ["set", "Scope=no-such-scope"]).rc).toBe(0);
    const refused = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(refused.kind, JSON.stringify(refused)).toBe("error");
    expect(refused.message).toContain(`Could not complete "${slug}"`);
    expect(refused.message).not.toContain('{"error"');
    expect(refused.message).not.toContain('"error":');
  });

  test("a misread Request Changes is undone in one step: revised shows the gate, and the approval records", () => {
    says(proj, "looks good, just double-check the naming later");
    report(proj, ["--stage", slug, "--result", "rejected", "--user-input", "Request Changes"]);
    says(proj, "no, I approved it");
    const again = report(proj, ["--stage", slug, "--result", "revised"]);
    expect(again.kind, JSON.stringify(again)).not.toBe("error");
    expect(report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]).kind).toBe("done");
  });
});

describe("the summary confirmation records the choice the agent read", () => {
  let proj: string;
  let slug: string;
  let questions: string;

  function summary(answer: string): void {
    writeFileSync(questions, [
      "# Feasibility Questions", "", "## Consolidated Summary Confirmation", "",
      "- Looks correct", "- Request changes", "", `[Answer]: ${answer}`, "",
    ].join("\n"));
  }

  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    slug = state(proj, ["get", "Current Stage"]).out.trim();
    questions = join(seededRecordDir(proj), "ideation", slug, `${slug}-questions.md`);
    mkdirSync(join(questions, ".."), { recursive: true });
    summary("");
    expect(log(proj, [
      "decision", "--stage", slug, "--checkpoint", "summary-confirmation", "--questions-file", questions,
      "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes",
    ]).rc).toBe(0);
    says(proj, "yep, that's right");
  });
  afterEach(() => cleanupTestProject(proj));

  const answer = (details: string) => log(proj, [
    "answer", "--stage", slug, "--checkpoint", "summary-confirmation", "--questions-file", questions, "--details", details,
  ]);

  test("Looks correct records with the person's reply behind it", () => {
    summary("Looks correct");
    const r = answer("Looks correct");
    expect(r.rc, r.out).toBe(0);
    expect(events(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(1);
  });

  test("Request changes carries what they asked to change", () => {
    summary("Request changes");
    const r = answer("Request changes: rename the handler");
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("rename the handler");
    // What to change is known, so the agent revises: the stage's work goes on,
    // and the revised summary's question is recorded before it is shown.
    expect(r.out).not.toContain("What should change?");
    expect(r.out).toMatch(/\blog(?:\.ts)? decision --checkpoint summary-confirmation --stage /);
    expect(turnEndIsOpen(proj)).toBe(false);
    expect(statSync(engineTouchMarkerPath(proj)).mtimeMs).toBeGreaterThan(statSync(humanTurnMarkerPath(proj)).mtimeMs);
  });

  // #2400: a bare Request changes is answered by the person next ("What
  // should change?"), so the turn ends there and the Stop hook lets it.
  test("a bare Request changes says to ask what should change, and the turn ends", () => {
    summary("Request changes");
    const r = answer("Request changes");
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain('Ask the free-text question \\"What should change?\\" and end the turn');
    expect(turnEndIsOpen(proj)).toBe(true);
  });

  // With nothing open to answer, their words had no row of their own, and the
  // next confirmation took them as its Person Reply.
  test("the words after a bare Request changes are recorded with that change request, not on the next confirmation", () => {
    summary("Request changes");
    const r = answer("Request changes");
    expect(r.rc, r.out).toBe(0);
    const asked = events(proj, "DECISION_RECORDED").at(-1);
    expect(auditBlockField(asked!.block, "Decision")).toBe("What should change?");
    const note = String(JSON.parse(r.out.split("\n").find((line) => line.startsWith("{")) as string).agent_note);
    const step = /`([^`]+)`/.exec(note)?.[1] ?? "";
    expect(step, note).toMatch(new RegExp(`\\blog(?:\\.ts)? answer --stage ${slug} --details `));
    says(proj, "rename the handler to onSave");
    const words = log(proj, ["answer", "--stage", slug, "--details", "rename the handler to onSave"]);
    expect(words.rc, words.out).toBe(0);
    const kept = events(proj, "QUESTION_ANSWERED").at(-1);
    expect(auditBlockField(kept!.block, "Person Reply")).toBe("rename the handler to onSave");
    summary("");
    expect(log(proj, [
      "decision", "--stage", slug, "--checkpoint", "summary-confirmation", "--questions-file", questions,
      "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes",
    ]).rc).toBe(0);
    says(proj, "Looks correct");
    summary("Looks correct");
    const confirmed = answer("Looks correct");
    expect(confirmed.rc, confirmed.out).toBe(0);
    const receipt = events(proj, "SUMMARY_CONFIRMATION_RECORDED").at(-1);
    expect(auditBlockField(receipt!.block, "Person Reply")).toBe("Looks correct");
  });

  // The protocol's quoting rule, through a real shell: single quotes keep a
  // backtick, a $(...), and a single quote (written '\'') exactly as typed.
  test.skipIf(process.platform === "win32")("single-quoted words reach the engine as typed, and nothing in them runs", () => {
    summary("Request changes");
    const words = "rename `foo` to $(touch pwned), and don't keep $HOME";
    const quoted = `'${`Request changes: ${words}`.replace(/'/g, "'\\''")}'`;
    const command = [
      `"${BUN}"`, `"${LOG}"`, "answer", "--stage", slug, "--checkpoint", "summary-confirmation",
      "--questions-file", `"${questions}"`, "--details", quoted, "--project-dir", `"${proj}"`,
    ].join(" ");
    const env: Record<string, string | undefined> = {
      ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION,
    };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
    const r = spawnSync("/bin/sh", ["-c", command], {
      cwd: proj, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(existsSync(join(proj, "pwned"))).toBe(false);
    const recorded = events(proj, "SUMMARY_CONFIRMATION_RECORDED");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].block).toContain(words);
  });

  test("--details that names no choice is refused without reading meaning into it", () => {
    summary("Looks correct");
    const r = answer("yep, that's right");
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("does not name a choice");
  });

  // #4065: the summary shown in Portuguese or Japanese, confirmed by the
  // number or the label as shown, records the English choice beside their
  // words; the English label still does.
  test.each([
    ["1", "1"], ["1. Está correto", "1"], ["Está correto", "Looks correct"],
    ["1. Looks correct", "1. Looks correct"],
    ["1。問題ありません", "1。"], ["Looks correct", "Looks correct"],
  ])("a reply of %s confirms the summary", (words, details) => {
    says(proj, words);
    summary("Looks correct");
    const r = answer(details);
    expect(r.rc, r.out).toBe(0);
    const receipt = events(proj, "SUMMARY_CONFIRMATION_RECORDED");
    expect(receipt).toHaveLength(1);
    expect(auditBlockField(receipt[0].block, "Details")).toBe("Looks correct");
    expect(auditBlockField(receipt[0].block, "Person Reply")).toContain(words);
  });

  test.each([
    ["2. Solicitar alterações: renomear o handler", "2: renomear o handler", "renomear o handler"],
    ["2. 修正を依頼：ハンドラー名を変更", "2：ハンドラー名を変更", "ハンドラー名を変更"],
    ["2. Request changes: rename the handler", "2. Request changes: rename the handler", "rename the handler"],
  ])("a change asked for by number, in %s, keeps what to change", (words, details, feedback) => {
    says(proj, words);
    summary("Request changes");
    const r = answer(details);
    expect(r.rc, r.out).toBe(0);
    const receipt = events(proj, "SUMMARY_CONFIRMATION_RECORDED").at(-1);
    expect(auditBlockField(receipt!.block, "Details")).toBe("Request changes");
    expect(auditBlockField(receipt!.block, "Feedback")).toBe(feedback);
    expect(r.out).not.toContain("What should change?");
  });

  test("a bare number for Request changes, in any language, still asks what should change", () => {
    says(proj, "2. Solicitar alterações");
    summary("Request changes");
    const r = answer("2");
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("What should change?");
  });

  // Unclear is never an approval: nothing is recorded and the agent is told to
  // read their reply or ask them, never to have them type the English label.
  // Words after the number other than its English label are not read, so a
  // translated label passed on as typed is refused, whichever option it names.
  test.each([
    "Está correto", "3", "2. Looks correct", "Resumo confirmado pelo usuário",
    "1. Está correto", "1. Solicitar alterações", "1. Changes requested", "option 1",
  ])(
    "--details %s confirms nothing, and the step never asks them to type English",
    (details) => {
      summary("Looks correct");
      const r = answer(details);
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("does not name a choice");
      expect(r.out).toContain("never ask them to type the English label");
      // The refusal names the shapes a number may take.
      expect(r.out).toContain("with that option's English label after it, or with a colon and what they asked to change");
      expect(r.out).toContain("No other words after the number are read");
      expect(events(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(0);
    },
  );

  test("the questions file holds the English label whatever language the summary was shown in", () => {
    summary("Está correto");
    const r = answer("1");
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("Write that English label there whatever language the summary was shown in");
    expect(events(proj, "SUMMARY_CONFIRMATION_RECORDED")).toHaveLength(0);
  });
});

describe("a protected checkpoint question keeps the person's reply", () => {
  const session = "own-words";
  const target = { commandSha256: "a".repeat(64) };
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-construction.md");
    mintProtectedQuestion(proj, { kind: "verification-command", session, target });
  });
  afterEach(() => cleanupTestProject(proj));

  const require = (choice: "Approve" | "Request Changes") => requireProtectedResponse(proj, session, {
    kind: "verification-command", targetDigest: protectedTargetDigest(target), choice,
  });

  test("any reply is kept verbatim, with no choice read into it", () => {
    expect(recordProtectedHumanResponse(proj, session, "looks fine but use the full suite", null).recorded).toBe(true);
    const response = readProtectedResponse(proj, session);
    expect(response?.choice).toBeUndefined();
    expect(response?.words).toBe("looks fine but use the full suite");
    expect(readProtectedQuestion(proj, session)?.replied).toBe(true);
    expect(() => require("Approve")).not.toThrow();
  });

  test("a question then an answer: both kept, in order, and the latest decides", () => {
    recordProtectedHumanResponse(proj, session, "what does this command run?", null);
    recordProtectedHumanResponse(proj, session, "ok, approve it", null);
    expect(readProtectedResponse(proj, session)?.words).toBe("what does this command run?\nok, approve it");
    expect(() => require("Approve")).not.toThrow();
  });

  test.each(["2", "Request Changes", "request changes."])("a typed %s is kept as typed: no choice is read into it, and the agent's reading stands", (reply) => {
    recordProtectedHumanResponse(proj, session, reply, null);
    expect(readProtectedResponse(proj, session)?.choice).toBeUndefined();
    expect(readProtectedResponse(proj, session)?.words).toBe(reply);
    expect(() => require("Request Changes")).not.toThrow();
    expect(() => require("Approve")).not.toThrow();
  });

  test("nothing is recorded without a reply", () => {
    expect(() => require("Approve")).toThrow(/requires the person's reply/);
    expect(recordProtectedHumanResponse(proj, session, "   ", null).recorded).toBe(false);
    // "Cancelled" typed by the person is their reply, kept for the conductor to read.
    expect(recordProtectedHumanResponse(proj, session, "Cancelled", null).recorded).toBe(true);
    expect(readProtectedResponse(proj, session)?.words).toBe("Cancelled");
  });

  // The way back it names runs on the install: the bolt route as this tree
  // invokes it, never a bare `aidlc bolt`, which no dispatcher has.
  test("a checkpoint answer with no question open names the install's bolt command", () => {
    let message = "";
    try {
      requireProtectedResponse(proj, "no-such-session", {
        kind: "checkpoint-approval", targetDigest: protectedTargetDigest({ units: ["alpha"] }), choice: "Approve",
      });
    } catch (error) {
      message = (error as Error).message;
    }
    const bolt = aidlcToolInvocation("bolt");
    expect(message).toContain("no such question is open for this session");
    expect(message).toContain(`${bolt} checkpoint --action ask`);
    expect(message).toContain(`${bolt} swarm-checkpoint --action ask`);
    expect(message).not.toContain("aidlc bolt ");
  });

  test("a long run of replies keeps the latest words, bounded", () => {
    const long = "x".repeat(PROTECTED_RESPONSE_WORDS_MAX_CHARS);
    recordProtectedHumanResponse(proj, session, "first", null);
    recordProtectedHumanResponse(proj, session, long, null);
    const words = readProtectedResponse(proj, session)?.words ?? "";
    expect(words.length).toBe(PROTECTED_RESPONSE_WORDS_MAX_CHARS);
    expect(words.endsWith("x")).toBe(true);
  });
});

describe("which question is open is syntax too", () => {
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
  });
  afterEach(() => cleanupTestProject(proj));

  test("a recorded question is open until it is answered", () => {
    const stage = "feasibility";
    expect(openDecisionBlock(proj, stage)).toBeNull();
    appendAuditEntry("DECISION_RECORDED", { Stage: stage, Decision: "Which login provider?", Options: "Cognito,Auth0" }, proj);
    expect(openDecisionBlock(proj, stage)).toContain("Which login provider?");
    appendAuditEntry("QUESTION_ANSWERED", { Stage: stage, Details: "Cognito" }, proj);
    expect(openDecisionBlock(proj, stage)).toBeNull();
  });
});

describe("a recovery question: a pick in a question box is recorded, every typed reply is the agent's to read", () => {
  let proj: string;
  let content: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, join(FIXTURES_DIR, "state-construction.md"));
    content = readFileSync(seededStateFile(proj), "utf-8");
  });
  afterEach(() => cleanupTestProject(proj));

  const remedies: ActiveDirectiveGuardRemedy[] = [
    { op: "reconfirm-summary", action: "Present the current summary again" },
    { op: "request-changes", action: "Ask what should change" },
  ];
  const ask = () => writeActiveDirectiveMarker(proj, {
    kind: "ask", ask_type: GUARD_RECOVERY_ASK_TYPE, stage: "functional-design", state_sha256: stateDigest(content), remedies,
  });
  const response = () => (JSON.parse(readFileSync(join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"), "utf-8")) as {
    guard_recovery_response?: { selected_op?: string | null; status?: string; picked_by?: string };
  }).guard_recovery_response;

  // A number, a remedy's name or the person's own words: the agent reads each.
  test.each([
    "1", "Present the current summary again", "2",
    "the first one", "Presnt the current summary again", "go with 2", "split the flow into two steps", "a", "b.",
  ])(
    "%s waits for the agent's reading",
    (reply) => {
      ask();
      expect(consumeSharedDirectiveAsk(proj, reply)).toBe(true);
      expect(response()?.selected_op ?? null).toBeNull();
    },
  );

  // The person is shown each way on by its plain name, and the agent may name
  // it when it records their reading.
  test("a shown name typed back is the agent's to read, and it can record it by name", () => {
    const named: ActiveDirectiveGuardRemedy[] = [
      { op: "reconfirm-summary", label: "Confirm the summary again", action: "Present the current summary again" },
      { op: "request-changes", label: "Request Changes", action: "Ask what should change" },
    ];
    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: GUARD_RECOVERY_ASK_TYPE, stage: "functional-design", state_sha256: stateDigest(content),
      remedies: named,
    });
    expect(consumeSharedDirectiveAsk(proj, "Confirm the summary again")).toBe(true);
    expect(response()?.selected_op ?? null).toBeNull();
    expect(recordGuardRecoveryChoice(proj, "Confirm the summary again", false)).toMatchObject({ op: "reconfirm-summary" });
    expect(response()).toMatchObject({ selected_op: "reconfirm-summary", picked_by: "person" });

    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: GUARD_RECOVERY_ASK_TYPE, stage: "functional-design", state_sha256: stateDigest(content),
      remedies: named,
    });
    consumeSharedDirectiveAsk(proj, "let's go over the summary once more");
    expect(recordGuardRecoveryChoice(proj, "Confirm the summary again", false)).toMatchObject({ op: "reconfirm-summary" });
  });

  test("several picks in a picker are no one remedy: nothing is taken", () => {
    ask();
    const question = "How should we recover?";
    const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION,
        tool_input: { questions: [{ question, multiSelect: true, options: remedies.map((remedy) => ({ label: remedy.action })) }] },
        tool_response: { answers: { [question]: remedies.map((remedy) => remedy.action) } },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(response()?.selected_op ?? null).toBeNull();
    expect(response()?.picked_by).toBeUndefined();
  });

  test("Request Changes with what to change, read by the agent, is ready for the rejection that keeps their words", () => {
    ask();
    consumeSharedDirectiveAsk(proj, "split the save-search flow into two steps");
    const picked = recordGuardRecoveryChoice(proj, "Request Changes: split the save-search flow into two steps", true);
    expect(picked).toMatchObject({ op: "request-changes", awaitingWords: false });
    expect(response()).toMatchObject({ selected_op: "request-changes", status: "ready", picked_by: "person" });
    expect(guardRecoveryFeedbackStatus(proj, readFileSync(seededStateFile(proj), "utf-8"), "functional-design", undefined))
      .toBe("ready");
  });

  test("no tool holds the agent to a reading of a typed number: its record stands as it hands it", () => {
    ask();
    consumeSharedDirectiveAsk(proj, "2");
    expect(recordGuardRecoveryChoice(proj, "Present the current summary again", false).op).toBe("reconfirm-summary");
    expect(response()).toMatchObject({ selected_op: "reconfirm-summary", picked_by: "person" });
  });

  // The person replies again while the agent's first record waits for what
  // should change: that record no longer stands on their latest reply, and "2"
  // is never taken as the change.
  test("1 then 2: each typed reply is the agent's to read, and the record on the latest one stands", () => {
    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: GUARD_RECOVERY_ASK_TYPE, stage: "functional-design", state_sha256: stateDigest(content),
      remedies: [remedies[1], remedies[0]],
    });
    consumeSharedDirectiveAsk(proj, "1");
    expect(response()?.selected_op ?? null).toBeNull();
    recordGuardRecoveryChoice(proj, "request-changes", false);
    expect(response()).toMatchObject({ selected_op: "request-changes", status: "awaiting-feedback", picked_by: "person" });
    consumeSharedDirectiveAsk(proj, "2");
    expect(response()?.selected_op ?? null).toBeNull();
    expect(response()).not.toHaveProperty("feedback_sha256");
    expect(recordGuardRecoveryChoice(proj, "reconfirm-summary", false).op).toBe("reconfirm-summary");
    expect(guardRecoveryFeedbackStatus(proj, readFileSync(seededStateFile(proj), "utf-8"), "functional-design", undefined))
      .toBe("other-remedy");
  });

  test("the agent can correct its own misread in one step", () => {
    ask();
    consumeSharedDirectiveAsk(proj, "show me that again");
    recordGuardRecoveryChoice(proj, "request changes", false);
    consumeSharedDirectiveAsk(proj, "no, I meant show me the summary again");
    expect(recordGuardRecoveryChoice(proj, "Present the current summary again", false).op).toBe("reconfirm-summary");
    expect(response()).toMatchObject({ selected_op: "reconfirm-summary", picked_by: "person" });
  });

  // An action can carry a backtick-wrapped command for the agent to run later;
  // recording the pick passes the remedy's op, so nothing in the action runs.
  test.skipIf(process.platform === "win32")("the agent records a pick by its op through a shell, and the action's command never runs", () => {
    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: GUARD_RECOVERY_ASK_TYPE, stage: "functional-design", state_sha256: stateDigest(content),
      remedies: [
        { op: "reconfirm-summary", action: "Present the summary with `touch ran-from-action` and record it" },
        { op: "request-changes", action: "Ask what should change" },
      ],
    });
    consumeSharedDirectiveAsk(proj, "the first one, please");
    const env: Record<string, string | undefined> = {
      ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION,
    };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
    const command = [
      `"${BUN}"`, `"${LOG}"`, "answer", "--stage", "functional-design", "--checkpoint", "guard-recovery",
      "--details", '"reconfirm-summary"', "--project-dir", `"${proj}"`,
    ].join(" ");
    const r = spawnSync("/bin/sh", ["-c", command], {
      cwd: proj, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(existsSync(join(proj, "ran-from-action"))).toBe(false);
    expect(response()).toMatchObject({ selected_op: "reconfirm-summary", picked_by: "person" });
  });

  test("nothing is picked before the person replies", () => {
    ask();
    expect(() => recordGuardRecoveryChoice(proj, "Present the current summary again", false))
      .toThrow(/has not replied/);
  });
});

// From a live run: the person typed their own words into the picker at a
// Requirements question, the agent logged no answer, and the words were
// nowhere on record. What the box carried back is now on record question by
// question, and an answer the agent logs keeps the person's words.
describe("an ordinary question keeps the person's own words", () => {
  let proj: string;
  let slug: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    slug = state(proj, ["get", "Current Stage"]).out.trim();
    state(proj, ["checkbox", `${slug}=in-progress`]);
  });
  afterEach(() => cleanupTestProject(proj));

  const asks = (question: string, options: string) =>
    expect(log(proj, ["decision", "--stage", slug, "--decision", question, "--options", options]).rc).toBe(0);
  const field = (row: { block: string }, name: string) => auditBlockField(row.block, name);

  test("a typed reply rides on the answer the agent records", () => {
    asks("Which database?", "Postgres,SQLite");
    says(proj, "Postgres, because the team already runs it");
    const answered = log(proj, ["answer", "--stage", slug, "--details", "Postgres"]);
    expect(answered.rc, answered.out).toBe(0);
    const row = events(proj, "QUESTION_ANSWERED").at(-1)!;
    expect(field(row, "Details")).toBe("Postgres");
    expect(field(row, "Person Reply")).toBe("Postgres, because the team already runs it");
  });

  test("words typed into the picker are on record before any answer is logged, and the answer still records", () => {
    const question = "What should a zero price show as?";
    asks(question, "A. $0.00,B. Free");
    const words = "Keep the fix small: zero shows as $0.00 like any other price, and nothing else changes";
    picks(proj, words, ["A. $0.00", "B. Free"], question);
    const replied = events(proj, "QUESTION_REPLIED");
    expect(replied).toHaveLength(1);
    expect(field(replied[0], "Question")).toBe(question);
    expect(field(replied[0], "Reply")).toBe(words);
    expect(field(replied[0], "Session")).toBe(SESSION);
    // It spends no turn: the agent's answer still records, with the words.
    const answered = log(proj, ["answer", "--stage", slug, "--details", "A"]);
    expect(answered.rc, answered.out).toBe(0);
    expect(field(events(proj, "QUESTION_ANSWERED").at(-1)!, "Person Reply")).toBe(words);
  });

  test("a picked option is on record as picked, and Codex's box is read the same way", () => {
    asks("Which database?", "Postgres,SQLite");
    picks(proj, "SQLite", ["Postgres", "SQLite"], "Which database?");
    expect(events(proj, "QUESTION_REPLIED").map((row) => [field(row, "Question"), field(row, "Reply")]))
      .toEqual([["Which database?", "SQLite"]]);
    const env: Record<string, string | undefined> = {
      ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION,
    };
    delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
    const codex = (response: string) => spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", tool_name: "request_user_input", session_id: SESSION,
        tool_input: { questions: [{ id: "db", question: "Which database, really?", options: ["Postgres", "SQLite"] }] },
        tool_response: response,
      }),
      env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(codex(JSON.stringify({ answers: { db: { answers: ["Postgres"] } } })).status).toBe(0);
    expect(events(proj, "QUESTION_REPLIED").map((row) => [field(row, "Question"), field(row, "Reply")]))
      .toEqual([["Which database?", "SQLite"], ["Which database, really?", "Postgres"]]);
    expect(codex(JSON.stringify({ answers: {} })).status).toBe(0);
    expect(events(proj, "QUESTION_REPLIED")).toHaveLength(2);
    expect(events(proj, "QUESTION_UNANSWERED")).toHaveLength(1);
  });
});

// A gate row carries the person's words only when the engine can tell which
// chat ran the agent's command: the words are kept per chat. When it cannot
// (an opencode or Copilot agent shell, or an ancestry walk that runs out of its
// 50 ms on a loaded machine), the row says nothing at all about the person,
// which reads as though they never answered. These cases measure what happens
// on that path today.
describe("when the engine cannot tell which chat answered", () => {
  let proj: string;
  let slug: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    slug = state(proj, ["get", "Current Stage"]).out.trim();
    state(proj, ["checkbox", `${slug}=in-progress`]);
    state(proj, ["gate-start", slug]);
    says(proj, "looks good");
  });
  afterEach(() => cleanupTestProject(proj));

  const keptMessageId = (): string | null =>
    auditBlockField(
      events(proj, "HUMAN_TURN").filter((row) => auditBlockField(row.block, "Session") === SESSION).at(-1)?.block ?? "",
      "Message Id",
    );

  // A teammate's committed shard, named so it sorts after this machine's, with
  // its own earlier showing of this same gate and its own reply.
  function teammateShard(): void {
    const mine = seededAuditShard(proj);
    writeFileSync(join(dirname(mine), `zz-teammate-${basename(mine)}`), [
      "## STAGE_AWAITING_APPROVAL", "**Timestamp**: 2026-01-01T00:00:00Z",
      "**Event**: STAGE_AWAITING_APPROVAL", `**Stage**: ${slug}`, "", "---", "",
      "## HUMAN_TURN", "**Timestamp**: 2026-01-01T00:00:01Z", "**Event**: HUMAN_TURN",
      "**Session**: 01995000-7a11-7000-8000-0000000000aa", "**Origin**: person",
      "**Source**: typed", "**Message Id**: aaaaaaaa", "", "---", "",
    ].join("\n"));
  }

  const approves = (extra: Record<string, string> = {}) => run(
    ORCHESTRATE,
    ["report", "--stage", slug, "--result", "approved", "--user-input", "Approve", "--project-dir", proj],
    extra,
  );

  test("the row names the kept message instead of saying nothing", () => {
    const approved = approves({ AIDLC_SESSION_OVERRIDE: "" });
    expect(approved.rc, approved.out).toBe(0);
    const block = events(proj, "GATE_APPROVED").at(-1)?.block ?? "";
    expect(block, approved.out).not.toBe("");
    // Never a copy of their words on a row the engine cannot tie to them.
    expect(auditBlockField(block, "Person Reply")).toBeNull();
    expect(keptMessageId()).not.toBeNull();
    expect(auditBlockField(block, "Message Id")).toBe(keptMessageId());
  });

  test("with the chat known, their own words still land on the row", () => {
    const approved = approves();
    expect(approved.rc, approved.out).toBe(0);
    const block = events(proj, "GATE_APPROVED").at(-1)?.block ?? "";
    expect(auditBlockField(block, "Person Reply")).toBe("looks good");
  });
  // Two chats have replied since the gate was shown, so which of them answered
  // is not the engine's to guess: it points at neither.
  test("with two chats replying since the gate, the row points at neither", () => {
    says(proj, "yes do that", "01995000-7a11-7000-8000-00000000beef");
    const approved = approves({ AIDLC_SESSION_OVERRIDE: "" });
    expect(approved.rc, approved.out).toBe(0);
    const block = events(proj, "GATE_APPROVED").at(-1)?.block ?? "";
    expect(auditBlockField(block, "Person Reply")).toBeNull();
    expect(auditBlockField(block, "Message Id")).toBeNull();
  });
  // Shards are per clone and committed, and a concatenated read lists them in
  // filename order, which is not causal order. A teammate's shard must not
  // supply the pointer for an approval recorded here.
  test("a teammate's shard sorting after this machine's does not supply the pointer", () => {
    teammateShard();
    const approved = approves({ AIDLC_SESSION_OVERRIDE: "" });
    expect(approved.rc, approved.out).toBe(0);
    const block = events(proj, "GATE_APPROVED").at(-1)?.block ?? "";
    expect(auditBlockField(block, "Message Id")).not.toBe("aaaaaaaa");
    expect(auditBlockField(block, "Message Id")).toBe(keptMessageId());
  });
});
