// `log answer --on-instruction` records a choice the person left to the
// agent. The agent names the message that left it (`--message <id>`, or the
// message the question was logged naming); the engine proves the message is
// theirs, unspent and this chat's, and the record names it with their whole
// words. With none named, the answer stands on a reply of theirs since its
// question was logged, or is refused with the step to ask them: a reply from
// before the question gave the agent nothing to choose unless it names it. No
// quote is compared: words the agent passes with the flag (the form
// from before --message) are its own text, kept as such and claiming nothing,
// so a misread shows in the record instead of being hunted by a matcher. In a
// live run on Claude Code the agent once recorded its own summary as the
// person's instruction; now the record can only say the agent chose, reading a
// message of theirs it names.
// covers: cli:aidlc-log(answer), function:handleAnswer, function:proveMessage
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  auditBlockField, formatGuardPolicy, pendingPersonLines, readAuditShardEvents, resolveStageAnswerMode, setGuardPolicyLine,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { answerModeNote } from "../../dist/claude/.claude/tools/aidlc-directive.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { addPendingPersonLines, pendingPersonLinesPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { listMessages, readMessage, saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { cleanupTestProject, createTestProject, seededRecordDir, seedStateFile } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const REPO_ROOT = join(import.meta.dir, "..", "..");
const TOOLS = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const LOG = join(TOOLS, "aidlc-log.ts");
const STAGE = "feasibility";
const CHAT = "t-on-instruction-words";

const projects: string[] = [];
afterAll(() => {
  for (const p of projects) cleanupTestProject(p);
});

function project(): string {
  const p = createTestProject();
  projects.push(p);
  seedStateFile(p, "state-mid-ideation.md");
  return p;
}

function run(
  p: string, args: string[], input?: string, chat = CHAT, extra: Record<string, string> = {},
): { status: number; out: string } {
  const r = spawnSync(BUN, args, {
    cwd: p,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    env: {
      ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: chat,
      CLAUDE_PROJECT_DIR: p, AIDLC_PROJECT_DIR: p, ...extra,
    },
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const log = (p: string, args: string[], chat = CHAT) => run(p, [LOG, ...args, "--project-dir", p], undefined, chat);
const hook = (p: string, payload: object) => {
  const r = run(p, [join(TOOLS, "aidlc.ts"), "engine", "hook", "record-human-turn"], JSON.stringify(payload));
  expect(r.status, r.out).toBe(0);
};

// The person types `prompt` in Claude Code: the shipped human-turn hook keeps it.
const typed = (p: string, prompt: string) => hook(p, { hook_event_name: "UserPromptSubmit", session_id: CHAT, prompt });

// The person answers a Claude Code question box the agent asked.
const picked = (p: string, question: string, answer: string) => hook(p, {
  hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: CHAT,
  tool_input: { questions: [{ question, options: [{ label: "Let you decide" }, { label: "I will answer them" }] }] },
  tool_response: { answers: { [question]: answer } },
});

const leftToAgent = (p: string, pointer: string[], chat = CHAT) =>
  log(p, ["answer", "--stage", STAGE, "--details", "Q5: A; Q6: A; Q7: A", "--on-instruction", ...pointer], chat);

// The id of the message the latest turn kept.
const latestId = (p: string): string =>
  auditBlockField(readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN").at(-1)!.block, "Message Id")!;

function askQuestions(p: string): void {
  expect(log(p, ["decision", "--stage", STAGE, "--decision", "Q5-Q7", "--options", "A,B,C"]).status).toBe(0);
}

function answers(p: string) {
  return readAuditShardEvents(p).filter((row) => row.event === "QUESTION_ANSWERED");
}

function fieldOf(row: { block: string }, name: string): string | null {
  return row.block.match(new RegExp(`^\\*\\*${name}\\*\\*: (.*)$`, "m"))?.[1] ?? null;
}

const claimed = (row: { block: string }) =>
  fieldOf(row, "Answer Source") === "chosen by the agent, reading their message";

describe("t-on-instruction-words: a choice left to the agent names the message that left it", () => {
  test.each([
    { decision: "Build Failure", options: "Accept failure,Abort", kind: [] },
    { decision: "La compilation a échoué", options: "Retry with fix,Accept failure,Abort", kind: ["--question-kind", "build-failure"] },
  ])("Build Failure waits for the person's choice ($decision)", ({ decision, options, kind }) => {
    const p = project();
    const stage = ["--stage", "build-and-test"];
    appendAuditEntry("STAGE_STARTED", { Stage: "build-and-test" }, p);
    const ask = log(p, ["decision", ...stage, "--decision", decision, "--options", options, ...kind]);
    expect(ask.status, ask.out).toBe(0);
    typed(p, "please continue");
    const answer = ["answer", ...stage, "--details", "Accept failure"];
    const delegated = log(p, [...answer, "--on-instruction"]);
    expect(delegated.status, delegated.out).toBe(1);
    expect(answers(p)).toHaveLength(0);

    typed(p, "Accept the failure and proceed to the gate");
    const accepted = log(p, [...answer, "--message", latestId(p)]);
    expect(accepted.status, accepted.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Person Reply")).toBe("Accept the failure and proceed to the gate");
  });

  test("the person can delegate this build failure on a fresh reply, and a restarted stage has its own questions", () => {
    const p = project();
    const stage = ["--stage", "build-and-test"];
    const ask = ["decision", ...stage, "--decision", "Build Failure", "--options", "Accept failure,Abort"];
    const answer = ["answer", ...stage, "--details", "Abort", "--on-instruction"];
    appendAuditEntry("STAGE_STARTED", { Stage: "build-and-test" }, p);
    typed(p, "Use your recommendations for the rest");
    const earlier = latestId(p);
    expect(log(p, ask).status).toBe(0);
    expect(log(p, [...answer, "--message", earlier]).status).toBe(1);
    typed(p, "Use your judgment about this failure");
    const delegated = log(p, [...answer, "--message", latestId(p)]);
    expect(delegated.status, delegated.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
    expect(log(p, ask).status).toBe(0);
    appendAuditEntry("STAGE_STARTED", { Stage: "build-and-test" }, p);
    expect(log(p, ["decision", ...stage, "--decision", "Choose a test dataset", "--options", "A,B"]).status).toBe(0);
    typed(p, "You choose");
    const ordinary = log(p, ["answer", ...stage, "--details", "A", "--on-instruction"]);
    expect(ordinary.status, ordinary.out).toBe(0);
  });

  test("the agent's own words never stand for theirs: kept as its text, the claim only on their reply", () => {
    const p = project();
    askQuestions(p);
    typed(p, "Build a local CLI that converts CSV to JSON, and approve each gate.");
    const id = latestId(p);
    for (const quote of ["Grounded from the user request (approve each gate); confirm at summary.", "up to you", "ok"]) {
      const r = leftToAgent(p, [quote]);
      expect(r.status, r.out).toBe(0);
    }
    for (const row of answers(p)) {
      expect(claimed(row)).toBe(true);
      expect(fieldOf(row, "Message Id")).toBe(id);
      expect(fieldOf(row, "Instruction")).toBeNull();
    }
    expect(fieldOf(answers(p)[0], "Conductor Summary")).toBe("Grounded from the user request (approve each gate); confirm at summary.");
  });

  test("their message named: the claim, the message and its whole words, whatever words came with the flag", () => {
    const p = project();
    typed(p, "Q1 is B. Choose the recommended answers for the rest.");
    const id = latestId(p);
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    const row = answers(p)[0];
    expect(claimed(row)).toBe(true);
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe("Q1 is B. Choose the recommended answers for the rest.");
  });

  // The tool proves the message, never what it says: a message that left the
  // agent nothing to choose is still the agent's reading, and the record says
  // only that.
  test("the record says what the tool knows: the agent chose, reading the message it names", () => {
    const p = project();
    typed(p, "also add an export to CSV");
    const id = latestId(p);
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    const row = answers(p)[0];
    expect(fieldOf(row, "Answer Source")).toBe("chosen by the agent, reading their message");
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe("also add an export to CSV");
  });

  test("words in a file are the agent's own too", () => {
    const p = project();
    askQuestions(p);
    typed(p, "up to you & $HOME");
    const dir = join(seededRecordDir(p), ".aidlc-engine", "answer-text");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mine.txt"), "whatever you think\n");
    const r = log(p, ["answer", "--stage", STAGE, "--details", "A", "--on-instruction-file", ".aidlc-engine/answer-text/mine.txt"]);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Person Reply")).toBe("up to you & $HOME");
    expect(fieldOf(answers(p)[0], "Conductor Summary")).toBe("whatever you think");
  });

  test("the request that started the work can be the message that left it", () => {
    const p = project();
    appendAuditEntry("WORKFLOW_STARTED", { Request: "/aidlc Build it with the simplest stack and pick the defaults" }, p);
    typed(p, "Build it with the simplest stack and pick the defaults");
    const id = latestId(p);
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
  });

  test("in a question box, the message its reply came in is the one named", () => {
    const p = project();
    picked(p, "Shall I choose the answers for the three questions I added?", "Let you decide");
    const id = latestId(p);
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Message Id")).toBe(id);
  });

  test("a chat's first line, kept before that chat joined the work, is named from that chat", () => {
    const p = project();
    typed(p, "Looks correct");
    const other = "t-on-instruction-other-chat";
    saveMessage(p, {
      session: other, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt",
      text: "/aidlc carry on, and pick the defaults for me", picker: null, words: "carry on, and pick the defaults for me",
      settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    const id = listMessages(p).find((message) => message.session === other)!.id;
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id], other);
    expect(r.status, r.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
  });

  // A live opencode run: the person approved the previous stage, and the same
  // turn ran on into this one, where the agent answered its questions for them
  // with no message of theirs since. The step names only this chat's messages
  // on this work, by id and time, never their words.
  test("no reply of theirs since the question, none named: refused with the step to ask them, nothing recorded", () => {
    const p = project();
    typed(p, "Approve, the ninth gate");
    const approve = latestId(p);
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Message Id": approve }, p);
    const other = saveMessage(p, {
      session: "t-on-instruction-other-chat", at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt",
      text: "you pick the answers", picker: null, words: "you pick the answers",
      settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    askQuestions(p);
    const r = leftToAgent(p, []);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain(
      "no reply of the person's is on record since this question was asked. Ask them, end the turn, and record the " +
        "choice they make.",
    );
    expect(r.out).toContain(`${approve} (sent `);
    expect(r.out).not.toContain(other.id);
    expect(r.out).not.toContain("you pick the answers");
    expect(r.out).not.toContain("the ninth gate");
    expect(answers(p)).toHaveLength(0);
  });

  test("left before the question existed, in the message an approval spent: recorded by naming it", () => {
    const p = project();
    typed(p, "Approve, and choose the recommended answers for the next stage");
    const id = latestId(p);
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Message Id": id }, p);
    askQuestions(p);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
    expect(fieldOf(answers(p)[0], "Message Id")).toBe(id);
  });

  // The floor is the question's own row. A reply after the last decision and
  // before the question was logged left the agent no choice to make unless it
  // names that reply; a plain answer keeps its own floor and records on it.
  test("a reply from before the question was logged, none named: refused, that reply offered; named, recorded", () => {
    const p = project();
    typed(p, "Approve");
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Message Id": latestId(p) }, p);
    typed(p, "use the recommended answers for what you ask next");
    const id = latestId(p);
    askQuestions(p);
    const bare = leftToAgent(p, []);
    expect(bare.status, bare.out).not.toBe(0);
    expect(bare.out).toContain(`${id} (sent `);
    expect(bare.out).toContain("run the same command with --message <id>");
    expect(answers(p)).toHaveLength(0);
    const named = leftToAgent(p, ["--message", id]);
    expect(named.status, named.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
    expect(fieldOf(answers(p)[0], "Message Id")).toBe(id);
  });

  // The person's own switch for a session nobody can reply in: nothing is
  // refused, and the row claims no choice on a reply from before the question.
  test("with the human presence off switch, nothing is refused, and a reply from before the question carries no claim", () => {
    const p = project();
    typed(p, "A for all three");
    const id = latestId(p);
    askQuestions(p);
    const r = run(p, [LOG, "answer", "--stage", STAGE, "--details", "Q5: A", "--on-instruction", "--project-dir", p],
      undefined, CHAT, { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Message Id")).toBe(id);
    expect(claimed(answers(p)[0])).toBe(false);
  });

  test("the plain answer keeps its floor: a reply from before the question was logged records it", () => {
    const p = project();
    typed(p, "Approve");
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Message Id": latestId(p) }, p);
    typed(p, "A for all three");
    const id = latestId(p);
    askQuestions(p);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Q5: A; Q6: A; Q7: A"]);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Message Id")).toBe(id);
    expect(claimed(answers(p)[0])).toBe(false);
  });

  test("a reply after the question was logged, none named: recorded on that reply, the claim beside it", () => {
    const p = project();
    typed(p, "Approve");
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Message Id": latestId(p) }, p);
    askQuestions(p);
    typed(p, "up to you");
    const id = latestId(p);
    const r = leftToAgent(p, []);
    expect(r.status, r.out).toBe(0);
    const row = answers(p)[0];
    expect(claimed(row)).toBe(true);
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe("up to you");
  });

  // The line that started the work is kept before any row of the work names
  // it, so no turn of it is on the record: the step names it, and the agent
  // records the choice on it instead of asking again.
  test("a choice left in the line that started the work, none named: the step names that message, and naming it records", () => {
    const p = project();
    const opening = saveMessage(p, {
      session: CHAT, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt",
      text: "/aidlc build it and pick the defaults", picker: null, words: "build it and pick the defaults",
      settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    appendAuditEntry("WORKFLOW_STARTED", { Request: "/aidlc build it and pick the defaults" }, p);
    askQuestions(p);
    const bare = leftToAgent(p, []);
    expect(bare.status, bare.out).not.toBe(0);
    expect(bare.out).toContain(`${opening.id} (sent `);
    expect(answers(p)).toHaveLength(0);
    const named = leftToAgent(p, ["--message", opening.id]);
    expect(named.status, named.out).toBe(0);
    expect(claimed(answers(p)[0])).toBe(true);
  });

  // Presence is a fact about the turn: a reply whose words the host left
  // empty is still theirs, and the row names its turn with no words claimed.
  test("a reply with no words kept, after the question: recorded on its turn, no words on the row", () => {
    const p = project();
    askQuestions(p);
    typed(p, "");
    const r = leftToAgent(p, []);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p)[0], "Person Reply")).toBeNull();
  });
});

// The person's own words leave the questions to the agent for the later stages
// too, said once. The agent records that as the way they answer ("Use your
// recommendations") on their message, and every later stage's answers stand on
// that record however many decisions came since; the message itself still backs
// no other decision. A one-stage wording records nothing and reaches as far as
// it does today. A live run met the opposite: from two decisions on, every
// later stage's answer was refused as spent.
describe("t-on-instruction-words: Use your recommendations, said once for the later stages too", () => {
  const STANDING = "Use your recommended answers here, and for the later stages too.";
  const ASSUMPTIONS = ["--decision", "Accept the assumptions?", "--options",
    "Accept assumptions,Convert to follow-up questions", "--question-kind", "assumption-confirmation"];
  const modeQuestion = (p: string) => log(p, [
    "decision", "--stage", STAGE, "--decision", "How would you like to answer the questions?",
    "--options", "Guide me,I'll edit the file,Chat", "--question-kind", "answer-mode",
  ]);
  const chooseForMe = (p: string, id: string) => {
    expect(modeQuestion(p).status).toBe(0);
    return log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages", "--on-instruction",
      "--message", id]);
  };
  // Two approvals of the person's, each on a later message of theirs.
  const twoDecisionsLater = (p: string) => {
    for (const stage of ["intent-capture", "market-research"]) {
      typed(p, "Approve");
      appendAuditEntry("GATE_APPROVED", { Stage: stage, "User Input": "Approve", "Message Id": latestId(p) }, p);
    }
  };
  const said = (out: string): { agent_note?: string } => {
    const line = out.split("\n").find((entry) => entry.startsWith("{\"emitted\""));
    return JSON.parse(line ?? "{}") as { agent_note?: string };
  };
  const standingRun = (p: string): string => {
    typed(p, STANDING);
    const id = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    const recorded = chooseForMe(p, id);
    expect(recorded.status, recorded.out).toBe(0);
    twoDecisionsLater(p);
    askQuestions(p);
    return id;
  };

  test("two decisions later the answer stands on their recorded way: their message and words on the row", () => {
    const p = project();
    const id = standingRun(p);
    const bare = leftToAgent(p, []);
    expect(bare.status, bare.out).toBe(0);
    const row = answers(p).at(-1)!;
    expect(claimed(row)).toBe(true);
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe(STANDING);
    const named = leftToAgent(p, ["--message", id]);
    expect(named.status, named.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(id);
  });

  test("it stands after the store has dropped their message record: the words come from the recorded way", () => {
    const p = project();
    const id = standingRun(p);
    for (const path of new Bun.Glob(`**/messages/${id}.json`).scanSync({ cwd: p, dot: true })) unlinkSync(join(p, path));
    expect(readMessage(p, id)).toBeNull();
    const r = leftToAgent(p, []);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(id);
    expect(fieldOf(answers(p).at(-1)!, "Person Reply")).toBe(STANDING);
  });

  test("the assumption confirmation is answered on their way; the learnings and blocking-sensor questions are not", () => {
    const q = project();
    standingRun(q);
    expect(log(q, ["decision", "--stage", STAGE, ...ASSUMPTIONS]).status).toBe(0);
    const taken = leftToAgent(q, []);
    expect(taken.status, taken.out).toBe(0);
    expect(claimed(answers(q).at(-1)!)).toBe(true);
    const p = project();
    standingRun(p);
    const before = answers(p).length;
    for (const asked of [
      ["--decision", "You asked me to rename it. Keep that for next time?", "--options",
        "Yes, for this project,Yes, for the team,No", "--question-kind", "learnings-note"],
      ["--decision", "Blocking gate sensor failure", "--options", "Fix findings,Override blocking sensors"],
    ]) {
      expect(log(p, ["decision", "--stage", STAGE, ...asked]).status).toBe(0);
      const r = leftToAgent(p, []);
      expect(r.status, r.out).not.toBe(0);
    }
    expect(answers(p)).toHaveLength(before);
  });

  // The engine's own questions are known by their owners, which also read a
  // row logged without its Question Kind by the choices it offers.
  test("an engine question logged without its kind is known by its choices: still not reached", () => {
    for (const options of ["Nothing to add,Add a note"]) {
      const p = project();
      standingRun(p);
      const before = answers(p).length;
      expect(log(p, ["decision", "--stage", STAGE, "--decision", "One more question", "--options", options]).status).toBe(0);
      const r = leftToAgent(p, []);
      expect(r.status, r.out).not.toBe(0);
      expect(answers(p)).toHaveLength(before);
    }
  });

  // A switch back whose message the agent did not name meets the floor every
  // answer has, which names the person's messages to choose from; nobody is
  // asked the mode question again.
  test("a switch back with no message named is pointed to the person's words, not refused as theirs", () => {
    const p = project();
    standingRun(p);
    typed(p, "let me answer them myself from now on");
    const back = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).not.toContain("stays the person's");
    expect(r.out).toContain(`If their message`);
    expect(r.out).toContain(back);
    const named = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", back]);
    expect(named.status, named.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(back);
  });

  // The person's presence switch (AIDLC_SKIP_HUMAN_PRESENCE_GUARD, or
  // `config flags --bypass`) stands every presence check aside, this one too.
  test("with the presence switch off, the engine's own question is recorded as before", () => {
    const p = project();
    standingRun(p);
    expect(log(p, ["decision", "--stage", STAGE, "--decision", "Anything to add?", "--options",
      "Nothing to add,Add a note", "--question-kind", "learnings-note"]).status).toBe(0);
    const r = run(p, [LOG, "answer", "--stage", STAGE, "--details", "Nothing to add", "--on-instruction",
      "--project-dir", p], undefined, CHAT, { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Nothing to add");
  });

  test("switching back is recorded on the words that asked for it, never on the earlier Use your recommendations", () => {
    const p = project();
    const id = standingRun(p);
    expect(modeQuestion(p).status).toBe(0);
    const unnamed = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction"]);
    expect(unnamed.status, unnamed.out).not.toBe(0);
    typed(p, "let me answer them myself");
    const back = latestId(p);
    const named = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", back]);
    expect(named.status, named.out).toBe(0);
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Details")).toBe("Guide me");
    expect(fieldOf(row, "Message Id")).toBe(back);
    expect(fieldOf(row, "Message Id")).not.toBe(id);
    askQuestions(p);
    const later = leftToAgent(p, []);
    expect(later.status, later.out).not.toBe(0);
  });

  // A live opencode run: with "Use your recommendations" recorded, the agent
  // put Intent Capture's assumption confirmation to itself at each later stage,
  // and the record said it accepted the assumptions reading the person's "1",
  // their approval of the stage before. The agent takes it on their recorded
  // way: the row says the agent chose, on the words that recorded it.
  test("at a later stage the assumption confirmation stands on their recorded way, not on their last approval", () => {
    for (const named of [false, true]) {
      const p = project();
      const id = standingRun(p);
      const approve = readAuditShardEvents(p).filter((row) => row.event === "GATE_APPROVED").at(-1)!;
      const approval = auditBlockField(approve.block, "Message Id")!;
      expect(log(p, ["decision", "--stage", STAGE, ...ASSUMPTIONS]).status).toBe(0);
      const r = leftToAgent(p, named ? ["--message", id] : []);
      expect(r.status, r.out).toBe(0);
      const row = answers(p).at(-1)!;
      expect(fieldOf(row, "Message Id")).toBe(id);
      expect(fieldOf(row, "Message Id")).not.toBe(approval);
      expect(fieldOf(row, "Person Reply")).toBe(STANDING);
      expect(claimed(row)).toBe(true);
    }
  });

  test("at the stage where they said it, too: the assumption confirmation is answered on their words", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    expect(chooseForMe(p, id).status).toBe(0);
    expect(log(p, ["decision", "--stage", STAGE, ...ASSUMPTIONS]).status).toBe(0);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe(STANDING);
    expect(claimed(row)).toBe(true);
  });

  test("with no way recorded, a choice left on their message still answers it, as before", () => {
    const p = project();
    typed(p, "go with your recommendations here");
    const id = latestId(p);
    expect(log(p, ["decision", "--stage", STAGE, "--decision", "Accept the assumptions?", "--options",
      "Accept assumptions,Convert to follow-up questions", "--question-kind", "assumption-confirmation"]).status).toBe(0);
    const r = leftToAgent(p, ["--message", id]);
    expect(r.status, r.out).toBe(0);
  });

  test("an unattended run is still refused", () => {
    const p = project();
    standingRun(p);
    const r = run(p, [LOG, "answer", "--stage", STAGE, "--details", "Q5: A", "--on-instruction", "--project-dir", p],
      undefined, CHAT, { AIDLC_UNATTENDED: "1" });
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("--on-instruction needs a person in the session");
  });

  test("the commands to record it come with a choice left on a message, only while none is recorded", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    askQuestions(p);
    const first = leftToAgent(p, ["--message", id]);
    expect(first.status, first.out).toBe(0);
    const note = said(first.out).agent_note ?? "";
    expect(note).toContain(`If their message ${id} also leaves the later stages' questions to you`);
    expect(note).not.toContain("--question-kind answer-mode");
    expect(note).toContain(`--details 'Use your recommendations' --later-stages --on-instruction --message ${id}`);
    const recorded = chooseForMe(p, id);
    expect(recorded.status, recorded.out).toBe(0);
    expect(said(recorded.out).agent_note ?? "").toContain('Then say, in one line: "I picked: <question: choice; ...>."');
    askQuestions(p);
    typed(p, "pick for me again");
    const again = leftToAgent(p, ["--message", latestId(p)]);
    expect(again.status, again.out).toBe(0);
    expect(said(again.out).agent_note ?? "").not.toContain("Use your recommendations");
  });

  // A live opencode run: the agent recorded Guide me on the person's words for
  // the later stages too, then of the two commands the hand-off gave it ran
  // only the answer, with no mode question open, and no way was recorded. The
  // hand-off gives that one command, and it records the way by itself.
  test("recorded as Guide me on their words, the one command the hand-off gives records Use your recommendations", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    const guide = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]);
    expect(guide.status, guide.out).toBe(0);
    askQuestions(p);
    const left = leftToAgent(p, ["--message", id]);
    expect(left.status, left.out).toBe(0);
    expect(said(left.out).agent_note ?? "").not.toContain("--question-kind answer-mode");
    const only = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages", "--on-instruction",
      "--message", id]);
    expect(only.status, only.out).toBe(0);
    expect(said(only.out).agent_note ?? "").toContain("Recorded: Use your recommendations");
    twoDecisionsLater(p);
    askQuestions(p);
    const later = leftToAgent(p, []);
    expect(later.status, later.out).toBe(0);
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe(STANDING);
  });

  // The stage at its approval gate: the one command still records the way (a
  // way of answering, never an approval), with Guard Policy on and off; any
  // other answer on instruction with no question open is refused there, as
  // before.
  test("at the stage's approval gate the one hand-off command records the way; other answers are refused as before", () => {
    for (const policy of ["strict", "off"] as const) {
      const p = project();
      const statePath = join(seededRecordDir(p), "aidlc-state.md");
      const atGate = readFileSync(statePath, "utf-8").replace(`- [-] ${STAGE}`, `- [?] ${STAGE}`);
      writeFileSync(statePath, setGuardPolicyLine(atGate, formatGuardPolicy(policy, "you")));
      appendAuditEntry("STAGE_AWAITING_APPROVAL", { Stage: STAGE }, p);
      typed(p, STANDING);
      const id = latestId(p);
      const other = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]);
      expect(other.status, other.out).not.toBe(0);
      expect(other.out).toContain("An approval is the person's own each time");
      const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages", "--on-instruction",
        "--message", id]);
      expect(r.status, r.out).toBe(0);
      expect(said(r.out).agent_note ?? "").toContain("Recorded: Use your recommendations");
      const row = answers(p).at(-1)!;
      expect(fieldOf(row, "Details")).toBe("Use your recommendations");
      expect(fieldOf(row, "Message Id")).toBe(id);
      expect(claimed(row)).toBe(true);
    }
  });

  test("a one-stage wording records no way: two decisions later its message is spent, as before", () => {
    const p = project();
    typed(p, "go with your recommendations here");
    const id = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    twoDecisionsLater(p);
    askQuestions(p);
    const bare = leftToAgent(p, []);
    expect(bare.status, bare.out).not.toBe(0);
    const named = leftToAgent(p, ["--message", id]);
    expect(named.status, named.out).not.toBe(0);
    expect(named.out).toContain("so it is spent");
  });

  // A live run: the person typed a one-stage wording at the mode question, and
  // a refusal that named "Use your recommendations" as the way out led the
  // agent to record it, so the later stages would have been answered for them.
  test("a one-stage wording typed at the mode question: the refusal names the three ways, never Use your recommendations", () => {
    const p = project();
    typed(p, "go with your recommendations here");
    expect(modeQuestion(p).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "go with your recommendations here", "--on-instruction",
      "--message", latestId(p)]);
    expect(r.status, r.out).not.toBe(0);
    const error = String((JSON.parse(r.out.split("\n").find((entry) => entry.startsWith("{")) ?? "{}") as { error?: string }).error ?? "");
    expect(error).toContain('"Guide me", "I\'ll edit the file" or "Chat"');
    expect(error.endsWith("their own words are kept beside it.")).toBe(true);
    expect(error).not.toContain("Use your recommendations");
  });

  // The way the agent records for them is the exact label only: words that
  // start with it but keep it to this stage are no label at all.
  test("words that start with the label but keep it to this stage record no way", () => {
    for (const words of ["Use your recommendations, just this stage", "Use your recommendations here"]) {
      const p = project();
      typed(p, words);
      expect(modeQuestion(p).status).toBe(0);
      const r = log(p, ["answer", "--stage", STAGE, "--details", words, "--on-instruction", "--message", latestId(p)]);
      expect(r.status, r.out).not.toBe(0);
      const error = String((JSON.parse(r.out.split("\n").find((entry) => entry.startsWith("{")) ?? "{}") as { error?: string }).error ?? "");
      expect(error).toContain('"Guide me", "I\'ll edit the file" or "Chat"');
      expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
    }
  });
  // The label records the lasting way only with --later-stages, the agent's
  // reading that the person's words leave the later stages to it too. A live
  // run met an agent that read one-stage words as such ("for this stage") and
  // still passed the label alone, which then recorded the lasting way.
  const modeRefusal = (words: string) =>
    `--details "${words}" does not name a way to answer. Pass the way the person chose, "Guide me", ` +
    "\"I'll edit the file\" or \"Chat\", as you read it from their reply; their own words are kept beside it.";
  const errorOf = (out: string) =>
    String((JSON.parse(out.split("\n").find((entry) => entry.startsWith("{")) ?? "{}") as { error?: string }).error ?? "");

  test("the label alone at the mode question meets the refusal with the three ways, word for word", () => {
    const p = project();
    typed(p, "Go with your recommendations here.");
    expect(modeQuestion(p).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction", "--message",
      latestId(p)]);
    expect(r.status, r.out).not.toBe(0);
    expect(errorOf(r.out)).toBe(modeRefusal("Use your recommendations"));
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
  });

  // --later-stages goes only with the label. A live opencode run met an agent
  // that read the person's words as leaving the later stages to it too and
  // passed Guide me with the flag at the mode question: Guide me was recorded
  // and the flag did nothing. Beside one of the three ways at the mode question
  // the flag is refused, nothing is recorded, and the refusal gives the
  // this-stage branch first. Away from the mode question the flag is read only
  // beside the label, as before.
  const LATER_STAGES_ALONE = "--later-stages goes only with --details 'Use your recommendations', so nothing was " +
    "recorded. If their words left only this stage's questions to you, run the same command without --later-stages; " +
    "if they also leave the later stages' questions to you, keep --later-stages and pass --details 'Use your " +
    "recommendations'.";

  test("--later-stages beside one of the three ways at the mode question is refused; the label with it then records", () => {
    for (const way of ["Guide me", "I'll edit the file", "Chat"]) {
      const p = project();
      typed(p, STANDING);
      const id = latestId(p);
      expect(modeQuestion(p).status).toBe(0);
      const before = answers(p).length;
      const r = log(p, ["answer", "--stage", STAGE, "--details", way, "--later-stages", "--on-instruction", "--message", id]);
      expect(r.status, `${way}: ${r.out}`).not.toBe(0);
      expect(errorOf(r.out)).toBe(LATER_STAGES_ALONE);
      expect(answers(p)).toHaveLength(before);
      const label = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages",
        "--on-instruction", "--message", id]);
      expect(label.status, label.out).toBe(0);
      const row = answers(p).at(-1)!;
      expect(fieldOf(row, "Details")).toBe("Use your recommendations");
      expect(fieldOf(row, "Message Id")).toBe(id);
    }
  });

  test("one-stage words: Guide me with --later-stages is refused, recorded without it, and the next stage asks them", () => {
    const p = project();
    typed(p, "Go with your recommendations here.");
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    const flagged = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--later-stages", "--on-instruction",
      "--message", id]);
    expect(flagged.status, flagged.out).not.toBe(0);
    expect(errorOf(flagged.out)).toBe(LATER_STAGES_ALONE);
    const guide = log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]);
    expect(guide.status, guide.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Guide me");
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
    twoDecisionsLater(p);
    askQuestions(p);
    const later = leftToAgent(p, []);
    expect(later.status, later.out).not.toBe(0);
  });

  test("a stage's answers with --later-stages and no question open are recorded, the flag doing nothing; the hand-off is given", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    const before = answers(p).length;
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Q1: A; Q2: B", "--later-stages", "--on-instruction",
      "--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(answers(p)).toHaveLength(before + 1);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Q1: A; Q2: B");
    expect(said(r.out).agent_note ?? "").toContain(`If their message ${id} also leaves the later stages' questions to you`);
    twoDecisionsLater(p);
    askQuestions(p);
    expect(leftToAgent(p, []).status).not.toBe(0);
  });

  test("a near label with --later-stages and no question open is a plain row nothing reads; the hand-off gives the exact command", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]).status).toBe(0);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations.", "--later-stages",
      "--on-instruction", "--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Use your recommendations.");
    expect(said(r.out).agent_note ?? "").toContain(
      `--details 'Use your recommendations' --later-stages --on-instruction --message ${id}`);
    twoDecisionsLater(p);
    askQuestions(p);
    expect(leftToAgent(p, []).status).not.toBe(0);
  });

  test("a stage's answers with --later-stages while its own question is open close it with them; the hand-off is given", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]).status).toBe(0);
    askQuestions(p);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Q5: A; Q6: A; Q7: A", "--later-stages", "--on-instruction",
      "--message", id]);
    expect(r.status, r.out).toBe(0);
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Details")).toBe("Q5: A; Q6: A; Q7: A");
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(said(r.out).agent_note ?? "").toContain(`If their message ${id} also leaves the later stages' questions to you`);
    const way = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages",
      "--on-instruction", "--message", id]);
    expect(way.status, way.out).toBe(0);
    expect(said(way.out).agent_note ?? "").toContain("Recorded: Use your recommendations");
  });

  test("the label with --later-stages at the mode question records the lasting way", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    const r = chooseForMe(p, id);
    expect(r.status, r.out).toBe(0);
    expect(said(r.out).agent_note ?? "").toContain("Recorded: Use your recommendations");
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Details")).toBe("Use your recommendations");
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(claimed(row)).toBe(true);
  });

  test("the label alone with no question open is refused and writes no answer row", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]).status).toBe(0);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    const before = answers(p).length;
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction", "--message", id]);
    expect(r.status, r.out).not.toBe(0);
    expect(answers(p)).toHaveLength(before);
    twoDecisionsLater(p);
    askQuestions(p);
    expect(leftToAgent(p, []).status).not.toBe(0);
  });

  test("the label with --later-stages and no question open records the lasting way", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]).status).toBe(0);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--later-stages", "--on-instruction",
      "--message", id]);
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Use your recommendations");
    twoDecisionsLater(p);
    askQuestions(p);
    const later = leftToAgent(p, []);
    expect(later.status, later.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(id);
  });

  test("the one-stage sentence recorded without the flag leaves the next stage asking the person", () => {
    const p = project();
    typed(p, "Go with your recommendations here.");
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    const label = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction", "--message", id]);
    expect(label.status, label.out).not.toBe(0);
    expect(errorOf(label.out)).toContain('"Guide me", "I\'ll edit the file" or "Chat"');
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Guide me", "--on-instruction", "--message", id]).status).toBe(0);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
    twoDecisionsLater(p);
    askQuestions(p);
    const later = leftToAgent(p, []);
    expect(later.status, later.out).not.toBe(0);
  });
  // The refusal and the reader that counts a row as the lasting way look at the
  // same scope: the stage and Unit, the isolated --single rows apart. So the
  // label alone never slips past it beside a question open in another scope.
  test("the label alone beside a question open for another Unit is refused and is never read as lasting", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(log(p, ["decision", "--stage", STAGE, "--unit", "unit-a", "--decision", "Which layout?", "--options",
      "Table,Cards"]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--unit", "unit-b", "--details", "Use your recommendations",
      "--on-instruction", "--message", id]);
    expect(r.status, r.out).not.toBe(0);
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
  });

  test("the label alone beside an open --single question, without --single, is refused and is never read as lasting", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    expect(log(p, ["decision", "--stage", STAGE, "--single", "--decision", "Which layout?", "--options",
      "Table,Cards"]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction",
      "--message", id]);
    expect(r.status, r.out).not.toBe(0);
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
  });
  // The mode question open in the answer's own scope, with another scope's row
  // after it (a teammate's Unit question, or an isolated --single question):
  // the label alone meets the refusal with the three ways there too, and no
  // row the reader counts as lasting is written.
  test("the label alone at a mode question with another Unit's question after it meets the three ways", () => {
    const p = project();
    typed(p, "Go with your recommendations here.");
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["decision", "--stage", STAGE, "--unit", "unit-a", "--decision", "Which layout?", "--options",
      "Table,Cards"]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction", "--message", id]);
    expect(r.status, r.out).not.toBe(0);
    expect(errorOf(r.out)).toBe(modeRefusal("Use your recommendations"));
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
  });

  test("the label alone at a mode question with a --single question after it meets the three ways", () => {
    const p = project();
    typed(p, "Go with your recommendations here.");
    const id = latestId(p);
    expect(modeQuestion(p).status).toBe(0);
    expect(log(p, ["decision", "--stage", STAGE, "--single", "--decision", "Which layout?", "--options",
      "Table,Cards"]).status).toBe(0);
    const r = log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations", "--on-instruction", "--message", id]);
    expect(r.status, r.out).not.toBe(0);
    expect(errorOf(r.out)).toBe(modeRefusal("Use your recommendations"));
    expect(answers(p).filter((row) => fieldOf(row, "Details") === "Use your recommendations")).toHaveLength(0);
  });

  // Taken back with the one command stage-protocol.md section 3 names for a new
  // way: one of the three ways by its label, on instruction, naming the message
  // that said so. A live run on Claude Code met it at a later stage's approval
  // gate after its summary was confirmed: the answer was refused as the
  // summary's, and the record kept "Use your recommendations", which the next
  // stage reads to choose for them. The summary guard stays on in these cases
  // (the runner's fixture profile switches it off).
  const SUMMARY_ON = { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "0" };
  const SUMMARY_OFF = { AIDLC_DISABLE_SUMMARY_CONFIRMATION: "1" };
  const TAKE_BACK = "from now on I'd rather answer the questions myself again";
  const logWith = (p: string, args: string[], extra: Record<string, string>) =>
    run(p, [LOG, ...args, "--project-dir", p], undefined, CHAT, extra);
  const takeBack = (p: string, id: string | null, extra: Record<string, string>, details = "Guide me") =>
    logWith(p, ["answer", "--stage", STAGE, "--details", details, "--on-instruction", ...(id === null ? [] : ["--message", id])],
      extra);
  // Their way in effect and this stage's questions answered on it: none open.
  // Returns the message their way was recorded on.
  const answeredOnTheirWay = (p: string, extra: Record<string, string>): string => {
    const standing = standingRun(p);
    const r = logWith(p, ["answer", "--stage", STAGE, "--details", "Q5: A; Q6: A; Q7: A", "--on-instruction"], extra);
    expect(r.status, r.out).toBe(0);
    return standing;
  };
  // The summary shown with their chosen answers, and their "Looks correct" recorded with its checkpoint.
  const confirmSummary = (p: string) => {
    const dir = join(seededRecordDir(p), "ideation", STAGE);
    mkdirSync(dir, { recursive: true });
    const questions = join(dir, `${STAGE}-questions.md`);
    writeFileSync(questions, [
      "# Feasibility Questions", "", "## Q5", "", "- A", "- B", "", "[Answer]: A", "",
      "## Consolidated Summary Confirmation", "", "- Looks correct", "- Request changes", "", "[Answer]:", "",
    ].join("\n"));
    const asked = logWith(p, ["decision", "--stage", STAGE, "--checkpoint", "summary-confirmation", "--questions-file",
      questions, "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"], SUMMARY_ON);
    expect(asked.status, asked.out).toBe(0);
    typed(p, "Looks correct");
    writeFileSync(questions, readFileSync(questions, "utf-8").replace(/\[Answer\]:\n$/, "[Answer]: Looks correct\n"));
    const confirmed = logWith(p, ["answer", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file",
      questions, "--details", "Looks correct"], SUMMARY_ON);
    expect(confirmed.status, confirmed.out).toBe(0);
  };
  const atGate = (p: string, policy: "strict" | "off") => {
    const statePath = join(seededRecordDir(p), "aidlc-state.md");
    const state = readFileSync(statePath, "utf-8").replace(`- [-] ${STAGE}`, `- [?] ${STAGE}`);
    writeFileSync(statePath, setGuardPolicyLine(state, formatGuardPolicy(policy, "you")));
    appendAuditEntry("STAGE_AWAITING_APPROVAL", { Stage: STAGE }, p);
  };
  const modeQuestions = (p: string) => readAuditShardEvents(p).filter((row) =>
    row.event === "DECISION_RECORDED" && auditBlockField(row.block, "Question Kind") === "answer-mode");
  const takenBackRecorded = (p: string, id: string) => {
    const row = answers(p).at(-1)!;
    expect(fieldOf(row, "Details")).toBe("Guide me");
    expect(fieldOf(row, "Message Id")).toBe(id);
    expect(fieldOf(row, "Person Reply")).toBe(TAKE_BACK);
    expect(claimed(row)).toBe(true);
    expect(resolveStageAnswerMode(p)).toMatchObject({ mode: "guide", ask: false, reused_from: STAGE });
  };

  test("taken back at a later stage's approval gate, after its summary was confirmed: the one command records the way on their words, and the next stage reads it", () => {
    for (const policy of ["strict", "off"] as const) {
      const p = project();
      answeredOnTheirWay(p, SUMMARY_ON);
      confirmSummary(p);
      atGate(p, policy);
      expect(resolveStageAnswerMode(p).mode).toBe("recommended");
      typed(p, TAKE_BACK);
      const back = latestId(p);
      const asked = modeQuestions(p).length;
      const r = takeBack(p, back, SUMMARY_ON);
      expect(r.status, r.out).toBe(0);
      takenBackRecorded(p, back);
      expect(modeQuestions(p)).toHaveLength(asked + 1);
      expect(readAuditShardEvents(p).filter((row) => row.event === "ERROR_LOGGED")).toHaveLength(0);
      // Their questions are theirs again: an answer on no message of theirs is refused.
      askQuestions(p);
      expect(leftToAgent(p, []).status).not.toBe(0);
    }
  });

  test("taken back at the approval gate of a stage that owes no summary: the one command records the way, and the next stage reads it", () => {
    const p = project();
    answeredOnTheirWay(p, SUMMARY_OFF);
    atGate(p, "off");
    typed(p, TAKE_BACK);
    const back = latestId(p);
    const r = takeBack(p, back, SUMMARY_OFF);
    expect(r.status, r.out).toBe(0);
    takenBackRecorded(p, back);
  });

  // The mode question it answers goes on the record with it, the row the two
  // commands of the first stage's step write (answerModeNote), so the reader of
  // a recorded way reads the one command as it reads the two.
  test("taken back before the gate with the one command: recorded with the rows the two commands write, and the next stage reads it", () => {
    const note = answerModeNote({ mode: null, ask: true, reused_from: null, notice: "" }, STAGE, "aidlc engine log");
    const decision = /--decision "([^"]+)"/.exec(note)![1];
    const options = /--options "([^"]+)"/.exec(note)![1];
    const recorded: string[][] = [];
    for (const oneCommand of [false, true]) {
      const p = project();
      answeredOnTheirWay(p, SUMMARY_ON);
      typed(p, TAKE_BACK);
      const back = latestId(p);
      if (!oneCommand) {
        const asked = logWith(p, ["decision", "--stage", STAGE, "--decision", decision, "--options", options,
          "--question-kind", "answer-mode"], SUMMARY_ON);
        expect(asked.status, asked.out).toBe(0);
      }
      const r = takeBack(p, back, SUMMARY_ON);
      expect(r.status, r.out).toBe(0);
      takenBackRecorded(p, back);
      const rows = readAuditShardEvents(p);
      const answered = rows.findLastIndex((row) => row.event === "QUESTION_ANSWERED" &&
        auditBlockField(row.block, "Message Id") === back);
      // Each row as written, less its own time, question id and message id.
      const plain = (block: string) => block.replace(/^\*\*(Timestamp|Question Id|Message Id)\*\*: .*$/gm, "");
      recorded.push([plain(rows[answered - 1].block), plain(rows[answered].block)]);
      expect(auditBlockField(rows[answered - 1].block, "Question Kind")).toBe("answer-mode");
    }
    expect(recorded[1]).toEqual(recorded[0]);
  });

  // A way taken back stands on new words: a stage's answer on their way names
  // its question, or the message their way was recorded on.
  test("a stage's answer that is a way's label, recorded on their way with that one named, changes nothing", () => {
    const p = project();
    const standing = answeredOnTheirWay(p, SUMMARY_ON);
    const asked = modeQuestions(p).length;
    const r = takeBack(p, standing, SUMMARY_ON, "Chat");
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Chat");
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(standing);
    expect(modeQuestions(p)).toHaveLength(asked);
    expect(resolveStageAnswerMode(p).mode).toBe("recommended");
  });

  // A way's label with no message named reads both as a new way and as a
  // stage's answer on their way. An agent whose host hands it no message id
  // (a live run on opencode) recorded the take-back that way, after the gate
  // it was said at: it went on the record as an answer on the message their
  // way stands on, and the record kept "Use your recommendations", which the
  // next stage reads to choose for them. It is refused, and the step names
  // their messages after the one their way stands on, which can ask for a new one.
  const notAWay = (label: string) =>
    `"${label}" was not recorded as a new way of answering: that stands on the message of theirs that asked for it.`;
  const STAYS = "\"Use your recommendations\" stays their way, and this stage's answers name their questions, as in " +
    "--details '<Q1: choice; Q2: choice>'.";
  const sentAt = (p: string, id: string) => `${id} (sent ${readMessage(p, id)!.at})`;
  const notRecorded = (label: string, offered: string) =>
    `${notAWay(label)} If their message ${offered} asked for it, run the same command with --message <id>. Otherwise: ${STAYS}`;
  // An earlier reply of theirs that still stands is offered too, and two sent
  // in one second sort by their ids, so only the presence of this one is read.
  const refusedOffering = (out: string, label: string, p: string, id: string) => {
    expect(errorOf(out)).toStartWith(`${notAWay(label)} If their message `);
    expect(errorOf(out)).toContain(sentAt(p, id));
    expect(errorOf(out)).toEndWith(` asked for it, run the same command with --message <id>. Otherwise: ${STAYS}`);
  };

  test("taken back with no message named after the stage's approval was recorded: refused naming their message, and the same command naming it records the way", () => {
    const p = project();
    answeredOnTheirWay(p, SUMMARY_OFF);
    typed(p, TAKE_BACK);
    const back = latestId(p);
    appendAuditEntry("GATE_APPROVED", { Stage: STAGE, "User Input": "Approve", "Message Id": back }, p);
    const statePath = join(seededRecordDir(p), "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(`- [-] ${STAGE}`, `- [x] ${STAGE}`));
    const before = answers(p).length;
    const asked = modeQuestions(p).length;
    const bare = takeBack(p, null, SUMMARY_OFF);
    expect(bare.status, bare.out).not.toBe(0);
    refusedOffering(bare.out, "Guide me", p, back);
    expect(answers(p)).toHaveLength(before);
    expect(modeQuestions(p)).toHaveLength(asked);
    expect(resolveStageAnswerMode(p).mode).toBe("recommended");
    const named = takeBack(p, back, SUMMARY_OFF);
    expect(named.status, named.out).toBe(0);
    takenBackRecorded(p, back);
    expect(modeQuestions(p)).toHaveLength(asked + 1);
  });

  test("a way's label with no message named while their way stands, at a stage in progress: refused, and as that stage's answer it names its question", () => {
    const p = project();
    const standing = answeredOnTheirWay(p, SUMMARY_ON);
    const before = answers(p).length;
    const asked = modeQuestions(p).length;
    const bare = takeBack(p, null, SUMMARY_ON, "Chat");
    expect(bare.status, bare.out).not.toBe(0);
    expect(errorOf(bare.out)).toStartWith(notAWay("Chat"));
    expect(errorOf(bare.out)).toEndWith(STAYS);
    expect(errorOf(bare.out)).not.toContain(standing);
    expect(answers(p)).toHaveLength(before);
    const asQuestion = takeBack(p, null, SUMMARY_ON, "Q1: Chat");
    expect(asQuestion.status, asQuestion.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Q1: Chat");
    expect(fieldOf(answers(p).at(-1)!, "Message Id")).toBe(standing);
    expect(modeQuestions(p)).toHaveLength(asked);
    expect(resolveStageAnswerMode(p).mode).toBe("recommended");
  });

  // An answer spends no message, so the one their way stands on still stands
  // mid-stage; only a message after it can ask for a new way.
  test("taken back mid-stage while the message their way stands on still stands: the refusal offers only the message after it", () => {
    const p = project();
    typed(p, STANDING);
    const standing = latestId(p);
    expect(chooseForMe(p, standing).status).toBe(0);
    typed(p, TAKE_BACK);
    const back = latestId(p);
    const bare = takeBack(p, null, SUMMARY_OFF);
    expect(bare.status, bare.out).not.toBe(0);
    expect(errorOf(bare.out)).toBe(notRecorded("Guide me", sentAt(p, back)));
    expect(errorOf(bare.out)).not.toContain(standing);
    const named = takeBack(p, back, SUMMARY_OFF);
    expect(named.status, named.out).toBe(0);
    takenBackRecorded(p, back);
  });

  test("with a stage question open, a way's label on their message answers that question, as before", () => {
    const p = project();
    standingRun(p);
    typed(p, "Chat is fine for that one");
    const id = latestId(p);
    const asked = modeQuestions(p).length;
    const r = takeBack(p, id, SUMMARY_ON, "Chat");
    expect(r.status, r.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Details")).toBe("Chat");
    expect(modeQuestions(p)).toHaveLength(asked);
    expect(resolveStageAnswerMode(p).mode).toBe("recommended");
  });

  // The way is taken back only from their own "Use your recommendations". With
  // another way of theirs recorded, or with only a teammate's "Use your
  // recommendations", a way's label on their message at the gate is refused as
  // an approval, as it is with none recorded ("at the stage's approval gate the one
  // hand-off command records the way; other answers are refused as before").
  test("at the approval gate, a way's label on their message is still refused as an approval when their own Use your recommendations is not in effect", () => {
    // Another way of theirs: Chat, recorded at the mode question on their words.
    const own = project();
    typed(own, "let us chat about them");
    const chat = latestId(own);
    expect(modeQuestion(own).status).toBe(0);
    expect(log(own, ["answer", "--stage", STAGE, "--details", "Chat", "--on-instruction", "--message", chat]).status).toBe(0);
    // A teammate's: recorded in a clone of theirs, under their name.
    const team = project();
    spawnSync("git", ["init", "-q"], { cwd: team });
    spawnSync("git", ["config", "user.name", "Wes Web"], { cwd: team });
    appendAuditEntry("GATE_APPROVED", { Stage: "intent-capture", "Git Name": "Wes Web" }, team);
    typed(team, STANDING);
    expect(chooseForMe(team, latestId(team)).status).toBe(0);
    const audit = join(seededRecordDir(team), "audit");
    const [shard] = readdirSync(audit).filter((name) => name.endsWith(".md"));
    renameSync(join(audit, shard), join(audit, "aidlc-weshost-0123456789ab.md"));
    spawnSync("git", ["config", "user.name", "Wren Web"], { cwd: team });
    for (const [p, mode] of [[own, "chat"], [team, null]] as const) {
      atGate(p, "off");
      typed(p, TAKE_BACK);
      const before = answers(p).length;
      const asked = modeQuestions(p).length;
      const r = takeBack(p, latestId(p), SUMMARY_OFF);
      expect(r.status, r.out).not.toBe(0);
      expect(errorOf(r.out)).toBe("An approval is the person's own each time, so --on-instruction cannot record it. Ask them.");
      expect(answers(p)).toHaveLength(before);
      expect(modeQuestions(p)).toHaveLength(asked);
      expect(resolveStageAnswerMode(p).mode).toBe(mode);
    }
  });

  // No approval is ever recorded on instruction: at the gate only one of the
  // three ways by its exact label, on their named message, is taken as a way;
  // anything else on instruction there is refused as an approval, as before,
  // and a way's label with no message named meets its own refusal first.
  test("at the approval gate with their way in effect, an approval, a near label, a number or no message named is still refused", () => {
    const p = project();
    answeredOnTheirWay(p, SUMMARY_OFF);
    atGate(p, "off");
    typed(p, "approve");
    const id = latestId(p);
    const before = answers(p).length;
    const asked = modeQuestions(p).length;
    for (const details of ["Approve", "Guide me please", "1"]) {
      const r = takeBack(p, id, SUMMARY_OFF, details);
      expect(r.status, r.out).not.toBe(0);
      expect(errorOf(r.out)).toBe("An approval is the person's own each time, so --on-instruction cannot record it. Ask them.");
    }
    // A way's label with no message named meets its own refusal before the
    // gate's: the step names their message that can ask for a new way.
    const bare = takeBack(p, null, SUMMARY_OFF);
    expect(bare.status, bare.out).not.toBe(0);
    refusedOffering(bare.out, "Guide me", p, id);
    expect(answers(p)).toHaveLength(before);
    expect(modeQuestions(p)).toHaveLength(asked);
    expect(resolveStageAnswerMode(p).mode).toBe("recommended");
  });

  // The line the agent owes the person once it has chosen their answers on
  // their way, recorded at the mode question, rides the reply of the command
  // that records those answers, where its count and picks are there to fill. A
  // live run on opencode met it handed ahead of that command, and the person
  // never read it. A way recorded with the one command keeps it on its own
  // receipt: no answers command need follow it there.
  const FIRST_LINE = "You left <Stage>'s <N> questions to me, so I chose the recommended answers: " +
    "<question: choice; ...>. I'll do the same at the later stages and tell you what I picked each time. Say if you " +
    "want any of them changed, or if you'd rather answer the later ones yourself.";
  // Where AI-DLC's own line is kept for the person, the agent says only its picks.
  const PICKS_LINE = "I picked: <question: choice; ...>.";
  const chosenOnTheirWay = (p: string) => leftToAgent(p, []);
  const theWay = (p: string, id: string) => log(p, ["answer", "--stage", STAGE, "--details", "Use your recommendations",
    "--later-stages", "--on-instruction", "--message", id]);

  test("recorded at the mode question, the line to say comes with this stage's answers, not before them", () => {
    const p = project();
    typed(p, STANDING);
    const way = chooseForMe(p, latestId(p));
    expect(way.status, way.out).toBe(0);
    const first = said(way.out).agent_note ?? "";
    expect(first).toContain("Recorded: Use your recommendations");
    expect(first).toContain("--on-instruction`: its reply gives you the line to say.");
    expect(first).not.toContain("I'll do the same at the later stages");
    const chosen = chosenOnTheirWay(p);
    expect(chosen.status, chosen.out).toBe(0);
    expect(said(chosen.out).agent_note).toBe(`Say, in one line: "${PICKS_LINE}"`);
    const again = chosenOnTheirWay(p);
    expect(again.status, again.out).toBe(0);
    expect(said(again.out).agent_note).toBeUndefined();
  });

  test("the hand-off's own order: the line comes with the way, and the answers after it carry none", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    const way = theWay(p, id);
    expect(way.status, way.out).toBe(0);
    expect(said(way.out).agent_note ?? "").toContain(`Then say, in one line: "${PICKS_LINE}"`);
    const after = chosenOnTheirWay(p);
    expect(after.status, after.out).toBe(0);
    expect(said(after.out).agent_note).toBeUndefined();
  });

  // AI-DLC's own line, with no picks, waits for the next step the agent speaks
  // from in this chat (on Claude Code's CLI the shell hook shows it at once),
  // once, where the agent has chosen this stage's answers on their way.
  const OWN_LINE = "You left the Feasibility & Constraints questions to me, so I chose the recommended answers, and " +
    "I'll do the same at the later stages. Say if you'd rather answer them yourself.";
  const waiting = (p: string) => pendingPersonLines(p, CHAT).lines.filter((line) => line === OWN_LINE).length;

  test("recorded at the mode question, AI-DLC's own line waits once the answers are chosen on it, and only once", () => {
    const p = project();
    typed(p, STANDING);
    expect(chooseForMe(p, latestId(p)).status).toBe(0);
    expect(waiting(p)).toBe(0);
    expect(chosenOnTheirWay(p).status).toBe(0);
    expect(waiting(p)).toBe(1);
    expect(chosenOnTheirWay(p).status).toBe(0);
    expect(waiting(p)).toBe(1);
  });

  test("recorded with the one command after the answers chosen on its message, AI-DLC's own line waits once", () => {
    const p = project();
    typed(p, STANDING);
    const id = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", id]).status).toBe(0);
    expect(waiting(p)).toBe(0);
    expect(theWay(p, id).status).toBe(0);
    expect(waiting(p)).toBe(1);
  });

  test("taken back before a step said it, AI-DLC's own line comes off; the chat's other waiting lines stay", () => {
    const p = project();
    typed(p, STANDING);
    expect(chooseForMe(p, latestId(p)).status).toBe(0);
    expect(chosenOnTheirWay(p).status).toBe(0);
    expect(addPendingPersonLines(p, CHAT, ["Moved to the next stage."], { tool: true })).toBe(true);
    expect(waiting(p)).toBe(1);
    typed(p, TAKE_BACK);
    const r = takeBack(p, latestId(p), {});
    expect(r.status, r.out).toBe(0);
    expect(waiting(p)).toBe(0);
    expect(pendingPersonLines(p, CHAT).lines).toContain("Moved to the next stage.");
  });

  test("where no chat can hold AI-DLC's own line, the agent is handed its whole line", () => {
    const p = project();
    typed(p, STANDING);
    expect(chooseForMe(p, latestId(p)).status).toBe(0);
    // The chat's waiting lines cannot be written: a folder where their file goes.
    mkdirSync(pendingPersonLinesPath(p, CHAT), { recursive: true });
    const chosen = chosenOnTheirWay(p);
    expect(chosen.status, chosen.out).toBe(0);
    expect(said(chosen.out).agent_note).toBe(`Say, in one line: "${FIRST_LINE}"`);
  });

  test("after the person answered the stage themselves, the way for the later stages carries no line of AI-DLC's", () => {
    const p = project();
    askQuestions(p);
    typed(p, "Q5 A, Q6 A, Q7 A");
    expect(log(p, ["answer", "--stage", STAGE, "--details", "Q5: A; Q6: A; Q7: A"]).status).toBe(0);
    typed(p, "From the next stage on, use your recommended answers.");
    expect(theWay(p, latestId(p)).status).toBe(0);
    expect(waiting(p)).toBe(0);
  });

  test("at a later stage, the first answers chosen on the way carry no first-stage line", () => {
    const p = project();
    typed(p, STANDING);
    expect(chooseForMe(p, latestId(p)).status).toBe(0);
    twoDecisionsLater(p);
    const later = log(p, ["answer", "--stage", "scope-definition", "--details", "Q1: A; Q2: B", "--on-instruction"]);
    expect(later.status, later.out).toBe(0);
    expect(fieldOf(answers(p).at(-1)!, "Answer Source")).toBe("chosen by the agent, reading their message");
    expect(said(later.out).agent_note).toBeUndefined();
    expect(pendingPersonLines(p, CHAT).lines.filter((line) => line.startsWith("You left "))).toHaveLength(0);
  });

  test("set at the stage's approval gate with the one command, the way's own reply keeps the line", () => {
    const p = project();
    atGate(p, "off");
    typed(p, "Approve, and use your recommendations for the questions from now on");
    const way = theWay(p, latestId(p));
    expect(way.status, way.out).toBe(0);
    expect(said(way.out).agent_note ?? "").toContain(`Then say, in one line: "${FIRST_LINE}"`);
  });

  test("set at the stage's approval gate at the mode question, the way's own reply keeps the line", () => {
    const p = project();
    atGate(p, "off");
    typed(p, "Approve, and use your recommendations for the questions from now on");
    const way = chooseForMe(p, latestId(p));
    expect(way.status, way.out).toBe(0);
    expect(said(way.out).agent_note ?? "").toContain(`Then say, in one line: "${FIRST_LINE}"`);
  });

  test("set in a second message after this stage's answers were left on a first, the way's own reply keeps the line", () => {
    const p = project();
    typed(p, "Up to you for these.");
    const first = latestId(p);
    askQuestions(p);
    expect(leftToAgent(p, ["--message", first]).status).toBe(0);
    typed(p, "Do that for the later stages too.");
    const way = theWay(p, latestId(p));
    expect(way.status, way.out).toBe(0);
    expect(said(way.out).agent_note ?? "").toContain(`Then say, in one line: "${FIRST_LINE}"`);
  });
});
