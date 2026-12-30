// covers: function:keptRepliesSinceStageStart, function:withKeptReplies, function:fitKeptReplies, function:keptMessagesLeftOutNote, function:tellMessagesLeftOut
//
// One message longer than the record keeps (8,000 characters, or 2,000 for an
// answer in a question box) took every reply of the stage off the step the next
// chat gets, the short ones too, and nobody was told. These cases seed a stage
// with the real prompt hook and run the packaged engine. What has to hold: such
// a message rides whole where it fits; where it does not, it goes the way every
// message left out goes, oldest first, by the file that holds it whole; one that
// is whole nowhere on this computer rides as far as it was kept, and the agent
// and the person are told; and the short replies stay.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { CUT_MESSAGE_PERSON_LINE } from "../../dist/claude/.claude/tools/aidlc-orchestrate.ts";
import { writeSessionSelectionNotice } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const TYPED_IN = "01995000-7a11-7000-8000-00000000c0de";
const LATER = "01995000-7a11-7000-8000-00000000beef";
const THIRD = "01995000-7a11-7000-8000-00000000cafe";
const STAGE = "feasibility";
const FOLDER = "aidlc/.aidlc-engine/sessions/messages/";
const KEPT_CHARS = 8000;

type Kept = { questions: string[]; answers: string[]; replies: string[]; note: string };
type Step = ReturnType<typeof runOrchestrateNext>;
type Host = { limit: number; engine: (proj: string) => string };
const COMMON: Host = { limit: 28 * 1024, engine: () => join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts") };
const COPILOT: Host = {
  limit: 19_000,
  engine: (proj) => {
    cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(proj, ".aidlc"), { recursive: true });
    return join(proj, ".aidlc", "tools", "aidlc-orchestrate.ts");
  },
};

let proj: string;
afterEach(() => cleanupTestProject(proj));

function env(session: string): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = {
    ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: session,
  };
  delete e.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete e.AIDLC_SESSION_OVERRIDE_SOURCE;
  // Which Claude Code runs the engine decides who shows a line: here the step carries it.
  delete e.CLAUDE_CODE_ENTRYPOINT;
  return e;
}

// The real hooks: the one that keeps the message, and the one at the turn's end in Claude Code's terminal.
function hook(payload: Record<string, unknown>, name = "record-human-turn", extra: Record<string, string> = {}): string {
  const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", name], {
    cwd: proj, input: JSON.stringify(payload), encoding: "utf-8",
    env: { ...env(String(payload.session_id)), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...extra },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
const stop = (session: string): string =>
  hook({ hook_event_name: "Stop", stop_hook_active: false, session_id: session }, "continue-workflow", { CLAUDE_CODE_ENTRYPOINT: "cli" });
const files = (): string[] => {
  try {
    return readdirSync(join(proj, FOLDER)).sort();
  } catch {
    return [];
  }
};
// Runs `keep` and gives the id of the one message it left on record.
function idOf(keep: () => void): string {
  const before = new Set(files());
  keep();
  const fresh = files().filter((name) => name.endsWith(".json") && !before.has(name));
  expect(fresh).toHaveLength(1);
  return fresh[0].slice(0, -".json".length);
}
const types = (prompt: string, session = TYPED_IN): string =>
  idOf(() => hook({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }));
const picks = (answers: Record<string, string>): string => {
  const questions = Object.keys(answers).map((question) =>
    ({ question, options: [{ label: "Something" }, { label: "Something else" }] }));
  return idOf(() => hook({
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: TYPED_IN,
    tool_input: { questions }, tool_response: { questions, answers },
  }));
};
// As a record from before whole copies were kept, or one over their size: only its first part is on this computer.
function onlyTheStartIsKept(id: string): void {
  expect(files()).toContain(`${id}.txt`);
  rmSync(join(proj, FOLDER, `${id}.txt`));
}

// Exactly `chars` characters, with `start` first and an end of its own, so half a note would show.
const note = (start: string, chars: number): string =>
  `${`${start} ${"They write each order down by hand and lose some. ".repeat(Math.ceil(chars / 50))}`.slice(0, chars - 5)} end.`;
const BAKERY = "Notes from the talk with the bakery about their bread orders first, and then the market stall.";
// Sixty characters, which end a word: how the line and the agent's sentence quote it.
const BAKERY_START = "Notes from the talk with the bakery about their bread orders";

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf-8");

function opened(): void {
  resetAidlcEnv();
  proj = createOrchestrationTestProject();
  seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-architect-agent" }, proj);
  blankAnswer(join(seededRecordDir(proj), "ideation", STAGE), STAGE);
}
function blankAnswer(dir: string, stage: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${stage}-questions.md`),
    "# Questions\n\n## Question 1\nWhat do they need?\n\nA) A list\nB) A report\nX) Other\n\n[Answer]:\n");
}

const nextAs = (session: string, host: Host = COMMON, extra: Record<string, string> = {}): Step =>
  runOrchestrateNext(host.engine(proj), proj, [], { cwd: proj, env: { ...env(session), ...extra } });
function keptOf(step: Step, host: Host = COMMON): Kept {
  expect(step.directive?.kind, step.out).toBe("run-stage");
  expect(bytes(step.directive)).toBeLessThanOrEqual(host.limit);
  expect(step.directive?.kept_replies, "what the step carries of their replies").toBeDefined();
  return step.directive?.kept_replies as Kept;
}
// The lines the step hands on about what the person wrote.
const said = (step: Step): string[] => ((step.directive?.change_notices ?? []) as string[])
  .filter((line) => line.startsWith("What you wrote earlier") || line.startsWith("AI-DLC kept only"));

// The words of the plan, whole.
const PLAIN_END = "Never ask them again what they already answered.";
const FIELDS = " (what they typed is in `words`, what they answered in a question box is in `picker`)";
const WORDS_ALONE = " (what they typed is in `words`)";
const LEFT_OUT = (which: string, names: string): string =>
  ` Not all of it fits in this step, so the oldest are left out here. That includes ${which}, in \`${FOLDER}\`: ${names}. ` +
  "The answers already written are in the questions file, so read it too before asking anything.";
const ONE = "their oldest message: read it first";
const MANY = (count: number): string => `their ${count} oldest messages: read them first`;
const IN_PART = ` The reply that starts "${BAKERY_START}" is kept only to its first 8,000 characters, so its end is missing.`;
const A1 = "What you wrote earlier was too much for AI-DLC to pass on in full, so your oldest message was left out, and the " +
  `agent was told where to read it. It starts "${BAKERY_START}". If its work misses something from it, paste that part again.`;
const A2 = (count: number): string =>
  `What you wrote earlier was too much for AI-DLC to pass on in full, so your ${count} oldest messages were left out, and ` +
  `the agent was told where to read them. The longest starts "${BAKERY_START}". If its work misses something from them, ` +
  "paste that part again.";
const NO_NAMES = " Not all of it fits in this step, so the oldest are left out here; the answers already written are in the " +
  "questions file, so read it before asking anything.";
const B1 = "What you wrote earlier was too much for AI-DLC to pass on in full, so your oldest message was left out. It starts " +
  `"${BAKERY_START}". If it still matters, paste it again.`;
const K_WITH_START = "AI-DLC kept only the first 8,000 characters of your message, so the work goes ahead from those. It starts " +
  `"${BAKERY_START}". To use all of it, save it as a file in this project and tell me the file's name.`;

describe("a long message that fits rides whole, with every other reply, and nobody is told anything", () => {
  const whole = (replies: string[]): void => {
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(kept.replies).toEqual(replies);
    expect(kept.note.endsWith(PLAIN_END)).toBe(true);
    expect(said(step)).toEqual([]);
  };

  test("1. between two short ones", () => {
    opened();
    const long = note(BAKERY, 9000);
    for (const reply of ["the shop owner", long, "once a month"]) types(reply);
    whole(["the shop owner", long, "once a month"]);
  });

  test("2. two long ones", () => {
    opened();
    const [first, second] = [note(BAKERY, 8300), note("Notes from the second call.", 8300)];
    types(first);
    types(second);
    whole([first, second]);
  });

  test("3. as the only reply", () => {
    opened();
    types(note(BAKERY, 12_000));
    whole([note(BAKERY, 12_000)]);
  });

  test("7. an answer of 3,000 characters in a question box beside picks", () => {
    opened();
    const long = note(BAKERY, 3000);
    picks({ "Who runs it?": "The shop owner" });
    picks({ "What do they do today?": long });
    // Where an answer of a box was cut, the box is one entry, its answers one under the other.
    picks({ "How often?": "Once a month", "What else?": long });
    whole(["The shop owner", long, `Once a month\n${long}`]);
  });

  test("8. a pick under a question of 3,000 characters stays one entry an answer", () => {
    opened();
    picks({ [`Is this right? ${note(BAKERY, 3000)}`]: "Something", "How often?": "Something else" });
    whole(["Something", "Something else"]);
  });

  test("13. at a Unit's own step in Construction", () => {
    resetAidlcEnv();
    proj = createTestProject();
    seedAidlcMemory(proj);
    const at = (stage: string, mark: string): string => `- [${mark}] ${stage} \u2014 EXECUTE`;
    writeFileSync(seededStateFile(proj), [
      "# AI-DLC State Tracking", "## Project Information", "- **Project**: a long note at a Unit's stage", "- **Project Type**: Greenfield",
      "- **Scope**: feature", "- **State Version**: 8", "- **Unit Ownership**: solo", "- **Skeleton Stance**: on",
      "## Scope Configuration", "- **Stages to Execute**: all", "- **Stages to Skip**: none", "- **Depth**: Standard", "- **Test Strategy**: Standard",
      "## Runtime State", "- **Construction Checkpoints**: enabled", "- **Construction Iteration**: unit-major", "- **Construction Execution**: serial",
      "## Stage Progress", "### CONSTRUCTION PHASE", at("functional-design", "-"), at("nfr-requirements", " "), at("nfr-design", " "),
      at("infrastructure-design", " "), at("code-generation", " "), at("build-and-test", " "),
      "## Current Status", "- **Lifecycle Phase**: CONSTRUCTION", "- **Current Stage**: functional-design", "- **Status**: Running", "",
    ].join("\n"));
    seedBoltDag(proj, ["alpha", "beta"]);
    blankAnswer(join(seededRecordDir(proj), "construction", "alpha", "functional-design"), "functional-design");
    const long = note(BAKERY, 9000);
    for (const reply of ["the shop owner", long]) types(reply);
    expect(nextAs(LATER).directive).toMatchObject({ stage: "functional-design", unit: "alpha" });
    whole(["the shop owner", long]);
  });

  test("15. a long /aidlc line gives its words, never its flags", () => {
    opened();
    const long = note(BAKERY, 9000);
    types(`/aidlc --review advisory ${long}`);
    whole([long]);
  });
});

describe("a long message that does not fit goes by the file that holds it whole, the oldest first", () => {
  const typedIn = (id: string): string => readFileSync(join(proj, FOLDER, `${id}.txt`), "utf-8");

  test("4. the oldest: the later replies stay, and the file named holds what was typed", () => {
    opened();
    const long = note(BAKERY, 14_000);
    const id = types(long);
    types("the shop owner");
    types("once a month");
    const step = nextAs(LATER, COPILOT);
    const kept = keptOf(step, COPILOT);
    expect(kept.replies).toEqual(["the shop owner", "once a month"]);
    // A .txt is the message itself: nothing is said there of fields it does not have.
    expect(kept.note.endsWith(`${PLAIN_END}${LEFT_OUT(ONE, `\`${id}.txt\``)}`)).toBe(true);
    expect(typedIn(id)).toBe(long);
    expect(said(step)).toEqual([A1]);
  });

  test("5. between two others: the older one goes with it", () => {
    opened();
    const [short, long] = [types(note("Said first.", 400)), types(note(BAKERY, 14_000))];
    types("once a month");
    const step = nextAs(LATER, COPILOT);
    const kept = keptOf(step, COPILOT);
    expect(kept.replies).toEqual(["once a month"]);
    expect(kept.note.endsWith(LEFT_OUT(MANY(2), `\`${short}.json\`${FIELDS}, \`${long}.txt\``))).toBe(true);
    expect(said(step)).toEqual([A2(2)]);
  });

  test("22. a short one after it goes with it: the .json name comes first with what is said of its fields, then the .txt name", () => {
    opened();
    const [long, short] = [types(note(BAKERY, 14_000)), types(note("Said later.", 7000))];
    const last = note("Said last.", 7900);
    types(last);
    const step = nextAs(LATER, COPILOT);
    const kept = keptOf(step, COPILOT);
    expect(kept.replies).toEqual([last]);
    expect(kept.note.endsWith(LEFT_OUT(MANY(2), `\`${short}.json\`${FIELDS}, \`${long}.txt\``))).toBe(true);
    expect(said(step)).toEqual([A2(2)]);
  });

  test("6. the newest, too long for any step: the step goes out with no reply on it and names all three files", () => {
    opened();
    const ids = [types("the shop owner"), types("once a month"), types(note(BAKERY, 40_000))];
    appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: "What do they need?", Options: "A,B,Other" }, proj);
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "A list" }, proj);
    const step = nextAs(LATER);
    const kept = keptOf(step);
    // What is on record of the stage's questions had room, so it stays.
    expect(kept).toMatchObject({ replies: [], questions: ["What do they need?"], answers: ["A list"] });
    expect(kept.note.endsWith(LEFT_OUT(MANY(3), `\`${ids[0]}.json\`, \`${ids[1]}.json\`${FIELDS}, \`${ids[2]}.txt\``))).toBe(true);
    expect(said(step)).toEqual([A2(3)]);
  });

  test("23. a box answer of 3,000 characters goes by its .json, and the agent is sent to `words`, where it is whole", () => {
    opened();
    const long = note(BAKERY, 3000);
    const id = picks({ "What do they do today?": long });
    const later = [1, 2].map((call) => note(`Notes from call ${call}.`, 6000));
    for (const reply of later) types(reply);
    const step = nextAs(LATER, COPILOT);
    const kept = keptOf(step, COPILOT);
    expect(kept.replies).toEqual(later);
    expect(kept.note.endsWith(`${PLAIN_END}${LEFT_OUT(ONE, `\`${id}.json\`${WORDS_ALONE}`)}`)).toBe(true);
    // The file as the hook wrote it: `picker` has less.
    expect(JSON.parse(readFileSync(join(proj, FOLDER, `${id}.json`), "utf-8"))).toMatchObject({
      source: "picker", cut: true, words: long, picker: [{ question: "What do they do today?", reply: long.slice(0, 2000) }],
    });
    expect(files()).not.toContain(`${id}.txt`);
  });

  test("24. one of each kind: each file beside the fields that hold its message whole, the .txt last", () => {
    opened();
    const typed = types(note(BAKERY, 9000));
    const box = picks({ "What do they do today?": note("They told us this.", 3000) });
    const short = types("the shop owner");
    types(note("Said last.", 40_000));
    const last = files().filter((name) => name.endsWith(".txt") && name !== `${typed}.txt`)[0];
    const kept = keptOf(nextAs(LATER));
    expect(kept.replies).toEqual([]);
    expect(kept.note.endsWith(LEFT_OUT(MANY(4), `\`${short}.json\`${FIELDS}, \`${box}.json\`${WORDS_ALONE}, \`${typed}.txt\`, \`${last}\``)))
      .toBe(true);
  });

  // The state it was met in: three notes a little over 8,000 characters.
  test("17. three long notes: the two newer ride whole and the oldest goes by its file", () => {
    opened();
    const notes = [note(BAKERY, 8141), note("Notes from the second call.", 8156), note("Notes from the third call.", 8134)];
    const ids = notes.map((text) => types(text));
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(kept.replies).toEqual(notes.slice(1));
    expect(kept.note.endsWith(LEFT_OUT(ONE, `\`${ids[0]}.txt\``))).toBe(true);
    expect(said(step)).toEqual([A1]);
  });

  test("16. in the chat it was just sent in: the line comes there once", () => {
    opened();
    const id = types(note(BAKERY, 40_000));
    const step = nextAs(TYPED_IN);
    expect(keptOf(step).note.endsWith(LEFT_OUT(ONE, `\`${id}.txt\``))).toBe(true);
    expect(said(step)).toEqual([A1]);
  });

  test("14. a second chat is told once too, and a run nobody attends tells nobody", () => {
    opened();
    const id = types(note(BAKERY, 40_000));
    expect(said(nextAs(LATER))).toEqual([A1]);
    types("/aidlc", LATER);
    expect(said(nextAs(LATER))).toEqual([]);
    expect(said(nextAs(THIRD))).toEqual([A1]);
    const unattended = nextAs("01995000-7a11-7000-8000-00000000f00d", COMMON, { AIDLC_UNATTENDED: "1" });
    expect(keptOf(unattended).note).toContain(`\`${id}.txt\``);
    expect(said(unattended)).toEqual([]);
  });
});

describe("a message that is whole nowhere on this computer rides as far as it was kept", () => {
  const long = note(BAKERY, 9000);
  const start = long.slice(0, KEPT_CHARS);

  test("10. between two short ones: all three ride, the agent hears that its end is missing, the person how to send it", () => {
    opened();
    types("the shop owner");
    onlyTheStartIsKept(types(long));
    types("once a month");
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(kept.replies).toEqual(["the shop owner", start, "once a month"]);
    expect(kept.note.endsWith(`${PLAIN_END}${IN_PART}`)).toBe(true);
    expect(said(step)).toEqual([K_WITH_START]);
    // Once in this chat, and once in the next.
    types("/aidlc", LATER);
    expect(said(nextAs(LATER))).toEqual([]);
    expect(said(nextAs(THIRD))).toEqual([K_WITH_START]);
  });

  test("11. as the newest reply", () => {
    opened();
    types("the shop owner");
    onlyTheStartIsKept(types(long));
    const step = nextAs(LATER);
    expect(keptOf(step).replies).toEqual(["the shop owner", start]);
    expect(said(step)).toEqual([K_WITH_START]);
  });

  test("12. with too much beside it: it goes by its file as the oldest, and both lines are said", () => {
    opened();
    const id = types(long);
    onlyTheStartIsKept(id);
    const later = [1, 2].map((call) => note(`Notes from call ${call}.`, 4500));
    for (const reply of later) types(reply);
    const step = nextAs(LATER, COPILOT);
    const kept = keptOf(step, COPILOT);
    expect(kept.replies).toEqual(later);
    // The sentence on the files ends the note: the person's line goes by that end.
    expect(kept.note.endsWith(`${PLAIN_END}${IN_PART}${LEFT_OUT(ONE, `\`${id}.json\`${FIELDS}`)}`)).toBe(true);
    expect(said(step).sort()).toEqual([K_WITH_START, A1].sort());
  });

  test("9. an answer of over 8,000 characters in a question box: main's own line, with no words quoted", () => {
    opened();
    picks({ "What do they do today?": long });
    types("once a month");
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(kept.replies).toEqual([start, "once a month"]);
    expect(kept.note.endsWith(`${PLAIN_END}${IN_PART}`)).toBe(true);
    expect(said(step)).toEqual([CUT_MESSAGE_PERSON_LINE]);
  });

  test("20. two of them: the agent reads one sentence on both, the person one line for each, each once in a chat", () => {
    opened();
    const second = note("Notes from the second call.", 9000);
    const secondStart = "Notes from the second call. They write each order down by";
    onlyTheStartIsKept(types(long));
    onlyTheStartIsKept(types(second));
    types("once a month");
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(kept.replies).toEqual([start, second.slice(0, KEPT_CHARS), "once a month"]);
    expect(kept.note.endsWith(`${PLAIN_END} The replies that start "${BAKERY_START}" and "${secondStart}" are kept only to ` +
      "their first 8,000 characters, so their ends are missing.")).toBe(true);
    expect(said(step).sort()).toEqual([K_WITH_START, K_WITH_START.replace(BAKERY_START, secondStart)].sort());
    types("/aidlc", LATER);
    expect(said(nextAs(LATER))).toEqual([]);
  });

  // The agent then has neither the part that was kept nor the file it is in, so the work does not go ahead from it.
  test("19. left out where the note has no room for the names of files: only main's line that it was left out is said", () => {
    // In Claude Code's terminal, where a hook shows the person's line and no step has it.
    const cli = { CLAUDE_CODE_ENTRYPOINT: "cli" };
    const withNewest = (newest: string): Step => {
      opened();
      onlyTheStartIsKept(types(long));
      types(newest);
      types("/aidlc", LATER);
      return nextAs(LATER, COMMON, cli);
    };
    // A newest reply that grows by all the room the step has left, and 60 bytes more, until the names no longer fit beside
    // it: a step this full gives up other parts of its own first.
    let last = "\u6708".repeat(7000);
    let step = withNewest(last);
    for (let tries = 0; tries < 4 && keptOf(step).note.includes(".json`"); tries++) {
      last += "\u6708".repeat(Math.ceil((COMMON.limit - bytes(step.directive) + 60) / 3));
      cleanupTestProject(proj);
      step = withNewest(last);
    }
    const kept = keptOf(step);
    expect(kept.replies).toEqual([last]);
    expect(kept.note.endsWith(`${PLAIN_END}${NO_NAMES}`), kept.note.slice(-420)).toBe(true);
    // The step has no room for the line either: Claude Code's terminal shows it at the turn's end.
    expect(stop(LATER)).toBe(JSON.stringify({ systemMessage: B1 }));
  });

  // `next` takes such a reply itself in the chat it was sent in, while the stage's question is open: the agent sends the
  // whole words by a file, or AI-DLC says its own line. The step says nothing of a message that way has taken.
  test("18. a message `next` has already taken up in this chat is not told of again there", () => {
    opened();
    appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: "What do they need?", Options: "A,B,Other" }, proj);
    onlyTheStartIsKept(types(long));
    const asked = nextAs(TYPED_IN);
    expect(asked.directive?.kind, asked.out).toBe("print");
    expect(String(asked.directive?.message)).toContain("The person's message is longer than the 8,000 characters AI-DLC keeps from the chat");
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "A list" }, proj);
    const step = nextAs(TYPED_IN);
    expect(keptOf(step).note.endsWith(IN_PART)).toBe(true);
    expect(said(step)).toEqual([]);
    expect(said(nextAs(LATER))).toEqual([K_WITH_START]);
  });

  test("21. nor when `next` has taken up a later message there since", () => {
    opened();
    appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: "What do they need?", Options: "A,B,Other" }, proj);
    for (const text of [long, note("Notes from the second call.", 9000)]) {
      onlyTheStartIsKept(types(text));
      const asked = nextAs(TYPED_IN);
      expect(asked.directive?.kind, asked.out).toBe("print");
    }
    appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: "A list" }, proj);
    const step = nextAs(TYPED_IN);
    expect(keptOf(step).replies).toHaveLength(2);
    expect(said(step)).toEqual([]);
  });
});

// A line said after the step was cut can push it over again, and it is cut a second time: the list is then the one the
// first cut left, and what is known of each message has to be asked by its place among all of them.
describe("a step that is cut twice asks the right message whether it is whole", () => {
  // About 20,000 bytes: alone beside the step it fits, and with the late line it does not.
  const wide = `${note("Notes from the second call.", 2000)}${"\u6708".repeat(6000)}`;
  const lateLine = `This chat now works on another piece of work. ${"It was moved here from the other chat. ".repeat(85)}`;

  test("25. the reply left by the first cut is kept only in part: the second takes it out by its file, and no reply is asked for again", () => {
    opened();
    const short = types(note(BAKERY, 5800));
    const part = types(`${wide}${"\u6708".repeat(1000)}`);
    onlyTheStartIsKept(part);
    // The late line is for a chat already on this work.
    expect(keptOf(nextAs(LATER)).replies).toEqual([wide]);
    writeSessionSelectionNotice(proj, LATER, lateLine);
    const step = nextAs(LATER);
    const kept = keptOf(step);
    expect(step.directive?.change_notices).toContain(lateLine);
    expect(kept.replies).toEqual([]);
    expect(kept.note.endsWith(LEFT_OUT(MANY(2), `\`${short}.json\`, \`${part}.json\`${FIELDS}`))).toBe(true);
  });

  test("26. the message left out first was kept only in part, the reply left is whole: main's stop asks for it in shorter messages", () => {
    opened();
    onlyTheStartIsKept(types(note(BAKERY, 9000)));
    types(wide);
    expect(keptOf(nextAs(LATER)).replies).toEqual([wide]);
    writeSessionSelectionNotice(proj, LATER, lateLine);
    const step = nextAs(LATER);
    expect(step.directive?.kind, step.out.slice(0, 600)).toBe("error");
    expect(String(step.directive?.message)).toContain("Your last reply is too long for AI-DLC to pass on in one piece.");
  });
});
