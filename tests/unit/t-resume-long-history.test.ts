// covers: function:fitKeptReplies, function:repliesSinceLastAnswer, function:tellMessagesLeftOut, function:linesAHookShows, function:inCodexTerminal, function:markedLinesMessage, function:keptMessagesLeftOutNote, function:lastReplyTooLong, function:oversizeDirectiveMessage
//
// A stage whose questions file still has a blank answer is handed back what the
// person replied since it started, with its questions and answers on record
// (t-resume-kept-replies). Nothing limited how much: a long stage's step grew
// past what one instruction can hold, and from then on every `next`, in a new
// chat or after a compaction too, answered only that the step could not be
// sent, a little longer with each message (four reports: Codex, Claude Code
// and Copilot, whose limit is lower). These cases seed such a stage with the
// real prompt hook and run the packaged engine. What has to hold: the step goes
// out; the replies no answer on record came after are the last to go, the
// newest never; a step that fits is not touched; and the size error names the
// person's reply only when that reply is what does not fit.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { CHANGE_NOTICES_NOTE } from "../../dist/claude/.claude/tools/aidlc-directive.ts";
import { addPendingPersonLines, writeSessionSelectionNotice } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995000-7a11-7000-8000-00000000c0de";
const LATER = "01995000-7a11-7000-8000-00000000beef";
const STAGE = "feasibility";
const LEFT_OUT = "the oldest are left out here";
const TREES = [
  ["claude", ".claude"], ["codex", ".codex"], ["copilot", ".aidlc"], ["cursor", ".cursor"], ["kiro", ".kiro"],
  ["kiro-ide", ".kiro"], ["opencode", ".aidlc"],
] as const;

type Kept = { questions: string[]; answers: string[]; replies: string[]; note: string };
type Host = { name: string; limit: number; engine: (proj: string) => string };

const COMMON: Host = {
  name: "the common limit",
  limit: 28 * 1024,
  engine: () => join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"),
};
const COPILOT: Host = {
  name: "Copilot's limit",
  limit: 19_000,
  engine: (proj) => {
    cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(proj, ".aidlc"), { recursive: true });
    return join(proj, ".aidlc", "tools", "aidlc-orchestrate.ts");
  },
};

function env(session: string): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_SKIP_ARTIFACT_GUARD: "1",
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: session,
  };
  delete e.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete e.AIDLC_SESSION_OVERRIDE_SOURCE;
  // Which Claude Code runs the engine decides who shows a line, so each case names it.
  delete e.CLAUDE_CODE_ENTRYPOINT;
  return e;
}

// What the person types, through the real UserPromptSubmit route every harness uses.
function says(proj: string, prompt: string): string {
  const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...env(SESSION), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
  return prompt;
}

const asked = (proj: string, question: string) =>
  appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: question, Options: "A,B,Other" }, proj);
const recorded = (proj: string, answer: string) =>
  appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: answer }, proj);

// Exactly `chars` characters, with a name first and an end, so half an entry would show.
const words = (name: string, chars: number) =>
  `${`${name}: ${"we keep the monthly report small and send it by mail. ".repeat(Math.ceil(chars / 54))}`.slice(0, chars - 4)} end`;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf-8");

// Where the messages are kept, and the agent's sentence that names the files of the ones left out, whole.
const FOLDER = "aidlc/.aidlc-engine/sessions/messages/";
const sentence = (ids: string[], count = ids.length): string => {
  const files = `\`${FOLDER}\`: ${ids.map((id) => `\`${id}.json\``).join(", ")} (what they typed is in \`words\`, what they ` +
    "answered in a question box is in `picker`).";
  const which = count > ids.length
    ? `their ${count} oldest messages. Read the ${ids.length} longest first, in ${files} The other ${count - ids.length === 1 ? "one there is" : `${count - ids.length} there are`} shorter.`
    : count === 1 ? `their oldest message: read it first, in ${files}` : `their ${count} oldest messages: read them first, in ${files}`;
  return ` Not all of it fits in this step, so the oldest are left out here. That includes ${which} The answers already ` +
    "written are in the questions file, so read it too before asking anything.";
};
const namedIn = (text: string): string[] => [...text.matchAll(/`([0-9a-f]{8})\.json`/g)].map((match) => match[1]);

function longStage(host: Host): { proj: string; next: () => ReturnType<typeof runOrchestrateNext> } {
  resetAidlcEnv();
  const proj = createOrchestrationTestProject();
  const engine = host.engine(proj);
  seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-architect-agent" }, proj);
  const dir = join(seededRecordDir(proj), "ideation", STAGE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${STAGE}-questions.md`),
    `# Feasibility questions\n${
      Array.from({ length: 14 }, (_, i) =>
        `\n## Question ${i + 1}\nWhat about point ${i + 1}?\n\nA) Yes\nB) No\nX) Other\n\n[Answer]:${i < 12 ? " A" : ""}\n`).join("")
    }`,
  );
  return { proj, next: () => runOrchestrateNext(engine, proj, [], { cwd: proj, env: env(LATER) }) };
}

for (const host of [COMMON, COPILOT]) {
  describe(`a stage with a long question history resumes at ${host.name}`, () => {
    let proj: string;
    let next: ReturnType<typeof longStage>["next"];
    beforeEach(() => {
      ({ proj, next } = longStage(host));
    });
    afterEach(() => cleanupTestProject(proj));

    test("the replies already answered go first, and what came after the last answer reaches the agent", () => {
      const said: string[] = [];
      for (let i = 1; i <= 10; i++) {
        asked(proj, words(`question ${i}`, 300));
        said.push(says(proj, words(`reply ${i}`, 2000)));
        recorded(proj, words(`answer ${i}`, 400));
      }
      const later = [words("the pending answer", 900), "why does it not go on?", "please continue"];
      for (const reply of later) said.push(says(proj, reply));
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
      expect(bytes(step.directive)).toBeLessThanOrEqual(host.limit);
      const kept = step.directive?.kept_replies as Kept;
      expect(kept.replies.length).toBeGreaterThanOrEqual(later.length);
      expect(kept.replies.length).toBeLessThan(said.length);
      expect(kept.replies).toEqual(said.slice(-kept.replies.length));
      expect([kept.questions.length, kept.answers.length]).toEqual([10, 10]);
      expect(kept.note).toContain(LEFT_OUT);
      // Its rules came in parts before it, and asking again gives the same step.
      expect(step.steering.length).toBeGreaterThan(0);
      expect(next().stdout).toBe(step.stdout);
    });

    // Leaving out replies alone would never make this one fit.
    test("questions and answers on record that are too long alone give way to two answers not written yet", () => {
      for (let i = 1; i <= 14; i++) {
        asked(proj, words(`question ${i}`, 900));
        recorded(proj, words(`answer ${i}`, 1200));
      }
      const later = [words("the first pending answer", 600), words("the second pending answer", 600), "please continue"];
      for (const reply of later) says(proj, reply);
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
      expect(bytes(step.directive)).toBeLessThanOrEqual(host.limit);
      const kept = step.directive?.kept_replies as Kept;
      expect(kept.replies).toEqual(later);
      // The questions are in the file whole, so they go before the answers; the newest answers stay.
      expect(kept.questions.length).toBeLessThan(14);
      expect(kept.questions.length === 0 || kept.answers.length === 14).toBe(true);
      expect(kept.answers.at(-1)).toBe(words("answer 14", 1200));
    });
  });
}

describe("a step is only touched when it does not fit, and the size error names what does not", () => {
  let proj: string;
  let next: ReturnType<typeof longStage>["next"];
  const start = (host: Host) => {
    ({ proj, next } = longStage(host));
  };
  afterEach(() => cleanupTestProject(proj));

  test("a step just under its limit keeps every entry and its note; a line said after the fit still goes out with it", () => {
    start(COMMON);
    asked(proj, "How would you like to answer the questions?");
    recorded(proj, "Guide me");
    const said = [says(proj, "1")];
    const { note } = next().directive?.kept_replies as Kept;
    expect(note.endsWith("Never ask them again what they already answered.")).toBe(true);
    // Under the limit by less than the room a cut step gets. The lead's persona and the rules leave the step as it
    // grows, so it is filled to within 500 bytes first; the last reply then fills it to the byte.
    const target = COMMON.limit - 100;
    for (let room = target; room > 0;) {
      const { rules_content: _rules, lead_persona: _persona, ...alone } = next().directive as Record<string, unknown>;
      room = target - bytes(alone) - bytes("") - 1;
      const last = room <= 500;
      said.push(says(proj, words("reply", last ? room : Math.min(7900, room - 300))));
      if (last) room = 0;
    }
    const whole = next().directive;
    expect(bytes(whole)).toBe(target);
    expect(whole?.kept_replies).toEqual({
      questions: ["How would you like to answer the questions?"], answers: ["Guide me"], replies: said, note,
    });

    const line = words("This chat now works on another piece of work", 200);
    writeSessionSelectionNotice(proj, LATER, line);
    const noticed = next();
    expect(noticed.directive?.kind, noticed.out).toBe("run-stage");
    expect(bytes(noticed.directive)).toBeLessThanOrEqual(COMMON.limit);
    expect(noticed.directive?.change_notices).toContain(line);
    const kept = noticed.directive?.kept_replies as Kept;
    expect(kept.replies).toEqual(said.slice(-kept.replies.length));
    const files = namedIn(kept.note);
    expect(files.length).toBeGreaterThan(0);
    expect(kept.note).toBe(`${note}${sentence(files)}`);
  });

  test("one last reply too long by itself is named, with the file to answer in, and a short message goes on", () => {
    start(COPILOT);
    says(proj, "1");
    says(proj, "\u6708".repeat(7000));
    const error = next().directive as { kind: string; message: string };
    expect(error.kind).toBe("error");
    expect(error.message).toContain("GitHub Copilot shows at most 19000 bytes of one command result. " +
      "Your last reply is too long for AI-DLC to pass on in one piece. Send it again as a few shorter messages, or " +
      "fill in every empty [Answer]: line in aidlc/");
    expect(error.message).toContain(`/ideation/${STAGE}/${STAGE}-questions.md, then ask AI-DLC to continue.`);
    expect(error.message).not.toContain("knowledge");
    says(proj, "A, once a month");
    const step = next();
    expect(step.directive?.kind, step.out).toBe("run-stage");
    expect((step.directive?.kept_replies as Kept).replies).toEqual(["A, once a month"]);
  });

  test("a step too long without any reply still names the knowledge files", () => {
    start(COPILOT);
    says(proj, "1");
    const data = join(proj, ".aidlc", "tools", "data", "harness.json");
    writeFileSync(data, JSON.stringify({ ...JSON.parse(readFileSync(data, "utf-8")), directiveMaxBytes: 9000 }));
    const dir = join(proj, ".aidlc", "knowledge", "aidlc-architect-agent");
    for (let i = 0; i < 110; i++) writeFileSync(join(dir, `team-practice-${i}.md`), `# Practice ${i}\n`);
    const error = next().directive as { kind: string; message: string };
    expect(error.kind).toBe("error");
    expect(error.message).toContain("The usual cause is a long list of knowledge files");
    expect(error.message).not.toContain("Your last reply");
  });
});

// A message left out is not gone: it is on this computer, in a file of its own. The step's note names those files to
// the agent, and AI-DLC tells the person once in each chat how many were left out, which, and what they can do.
describe("what is left out is named to the agent and told to the person", () => {
  const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const BAKERY = "Notes from the talk with the bakery about their bread orders first, and then the market stall.";
  // Sixty characters, which end a word.
  const BAKERY_START = "Notes from the talk with the bakery about their bread orders";
  const note = (start: string, chars: number) =>
    `${`${start} ${"They write each order down by hand and lose some. ".repeat(200)}`.slice(0, chars - 1)}!`;

  // The decided words, whole. `named` is whether the step's note names the files: only then was the agent told of any.
  const told = (count: number, start: string | null, named = true): string => {
    const one = start === null ? "" : ` It starts "${start}".`;
    const longest = start === null ? "" : ` The longest starts "${start}".`;
    if (!named) return count === 1
      ? `What you wrote earlier was too much for AI-DLC to pass on in full, so your oldest message was left out.${one} If it still matters, paste it again.`
      : `What you wrote earlier was too much for AI-DLC to pass on in full, so your ${count} oldest messages were left out.${longest} If anything in them still matters, paste it again.`;
    return count === 1
      ? `What you wrote earlier was too much for AI-DLC to pass on in full, so your oldest message was left out, and the agent was told where to read it.${one} If its work misses something from it, paste that part again.`
      : `What you wrote earlier was too much for AI-DLC to pass on in full, so your ${count} oldest messages were left out, and the agent was told where to read them.${longest} If its work misses something from them, paste that part again.`;
  };
  const ONLY_THE_RECORD = " Not all of it fits in this step, so the oldest are left out here; the answers already " +
    "written are in the questions file, so read it before asking anything.";

  let proj: string;
  afterEach(() => cleanupTestProject(proj));

  const keptOf = (step: ReturnType<typeof runOrchestrateNext>): Kept => {
    expect(step.directive?.kind, step.out).toBe("run-stage");
    return step.directive?.kept_replies as Kept;
  };
  const said = (step: ReturnType<typeof runOrchestrateNext>): string[] =>
    ((step.directive?.change_notices ?? []) as string[]).filter((line) => line.startsWith("What you wrote earlier"));
  // What the person said in a message, as its file has it.
  const wordsIn = (id: string): string[] => {
    const file = JSON.parse(readFileSync(join(proj, FOLDER, `${id}.json`), "utf-8")) as
      { words: string | null; picker: Array<{ reply: string | null }> | null };
    return file.picker === null ? [file.words ?? ""] : file.picker.flatMap(({ reply }) => (reply === null ? [] : [reply]));
  };
  const nextAs = (session: string, extra: Record<string, string> = {}, engine = COMMON.engine(proj)) =>
    runOrchestrateNext(engine, proj, [], { cwd: proj, env: { ...env(session), ...extra } });
  const hook = (name: string, payload: Record<string, unknown>, extra: Record<string, string> = {}): string => {
    const session = String(payload.session_id);
    const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", name], {
      cwd: proj, input: JSON.stringify(payload), encoding: "utf-8",
      env: { ...env(session), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...extra },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const types = (prompt: string, session = SESSION): string => {
    hook("record-human-turn", { hook_event_name: "UserPromptSubmit", session_id: session, prompt });
    return prompt;
  };
  // A message as that hook keeps it, without the hook's process: for the cases about what comes after.
  const kept = (text: string, session = SESSION, box = false): string => {
    const { id } = saveMessage(proj, {
      session, at: new Date().toISOString(), source: box ? "picker" : "prompt", text, words: text, settings: [],
      picker: box ? [{ question: "What did they say?", reply: text }] : null,
      route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    appendAuditEntry("HUMAN_TURN", { Session: session, Origin: "person", Source: "typed", "Message Id": id }, proj);
    return text;
  };
  // The stage, in a project where the hooks run: the person typed a command there, which is no reply.
  const opened = (host: Host): void => {
    ({ proj } = longStage(host));
    types("/aidlc");
  };
  const picks = (answers: Record<string, string>, blank: string[] = []): void => {
    const questions = [...Object.keys(answers), ...blank].map((question) =>
      ({ question, options: [{ label: "Something" }, { label: "Something else" }] }));
    hook("record-human-turn", {
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION,
      tool_input: { questions }, tool_response: { questions, answers },
    });
  };
  const stop = (session: string, extra: Record<string, string> = CLI): string =>
    hook("continue-workflow", { hook_event_name: "Stop", stop_hook_active: false, session_id: session }, extra);

  for (const host of [COMMON, COPILOT]) {
    test(`the note names the file of each message left out, and each file holds its words, at ${host.name}`, () => {
      opened(host);
      const engine = host.engine(proj);
      const all = [1, 2, 3, 4, 5, 6].map((i) => kept(note(`Notes from call ${i}.`, 5800)));
      const carried = keptOf(nextAs(LATER, {}, engine));
      const ids = namedIn(carried.note);
      expect(carried.replies.length).toBeGreaterThan(0);
      expect(ids.length).toBe(all.length - carried.replies.length);
      expect(ids.length).toBeGreaterThan(1);
      expect(ids.flatMap(wordsIn)).toEqual(all.slice(0, ids.length));
      expect(carried.note.endsWith(`Never ask them again what they already answered.${sentence(ids)}`)).toBe(true);
    });
  }

  test("the files named, then the replies still on the step, are all the person said, whatever kinds of turn they are", () => {
    opened(COMMON);
    types("1");
    types("/aidlc --status");
    appendAuditEntry("HUMAN_TURN", { Session: SESSION, Origin: "person", Source: "typed" }, proj);
    kept(note("Notes from the first call.", 5500));
    kept(note("Said in another chat.", 5500), LATER);
    kept(note("Notes from the second call.", 5500));
    picks({ "Who runs it?": "The shop owner", "How often?": "Once a month" }, ["Where does it run?"]);
    kept("please continue");
    const whole = keptOf(nextAs(LATER));
    expect(whole.note.endsWith("Never ask them again what they already answered.")).toBe(true);
    expect(whole.replies.length).toBe(7);
    const cut = keptOf(nextAs(LATER, {}, COPILOT.engine(proj)));
    const ids = namedIn(cut.note);
    expect(ids.length).toBeGreaterThan(1);
    expect([...ids.flatMap(wordsIn), ...cut.replies]).toEqual(whole.replies);
  });

  test("a question box half left out is named once, and its file holds the answer still on the step too", () => {
    opened(COMMON);
    const [first, second] = [note("Whoever is at the till.", 1900), note("At the end of each month.", 1900)];
    picks({ "Who runs it?": first, "How often?": second });
    // Filled to just under the limit, then a little over: less goes than one of the two answers holds.
    const target = COMMON.limit - 100;
    for (let room = target; room > 0;) {
      const { rules_content: _rules, lead_persona: _persona, ...alone } = nextAs(LATER).directive as Record<string, unknown>;
      room = target - bytes(alone) - bytes("") - 1;
      const last = room <= 500;
      kept(words("reply", last ? room : Math.min(7900, room - 300)));
      if (last) room = 0;
    }
    kept(words("one more", 300));
    const step = nextAs(LATER);
    const carried = keptOf(step);
    expect(carried.replies[0]).toBe(second);
    const ids = namedIn(carried.note);
    expect(ids.map(wordsIn)).toEqual([[first, second]]);
    expect(carried.note.endsWith(sentence(ids))).toBe(true);
    // An answer from a box has nothing to quote.
    expect(said(step)).toEqual([told(1, null)]);
  });

  test("a long run of one-word replies left out at Copilot's limit: the ten longest are named, the rest counted, and the step goes out", () => {
    opened(COPILOT);
    const engine = COPILOT.engine(proj);
    for (let i = 0; i < 150; i++) kept(i % 12 === 0 ? "certainly, yes" : "certainly");
    // Ten bytes over the limit with the newest one, in letters of three bytes: no reply is kept past 8,000 characters.
    const { rules_content: _rules, lead_persona: _persona, ...alone } = nextAs(LATER, {}, engine).directive as Record<string, unknown>;
    const last = kept("\u6708".repeat(Math.ceil((COPILOT.limit - bytes(alone) + 10) / 3)));
    const step = nextAs(LATER, {}, engine);
    const carried = keptOf(step);
    expect(bytes(step.directive)).toBeLessThanOrEqual(COPILOT.limit);
    expect(carried.replies.at(-1)).toBe(last);
    const count = 151 - carried.replies.length;
    expect(count).toBeGreaterThan(120);
    const ids = namedIn(carried.note);
    expect(ids.flatMap(wordsIn)).toEqual(Array.from({ length: 10 }, () => "certainly, yes"));
    expect(carried.note.endsWith(sentence(ids, count))).toBe(true);
    // A word or two is not worth quoting.
    expect(said(step)).toEqual([told(count, null)]);
  });

  test("eleven left out: ten are named, the shortest is the other one", () => {
    opened(COPILOT);
    const engine = COPILOT.engine(proj);
    const all = Array.from({ length: 11 }, (_, i) => kept(note(`Point ${i + 1} of the list.`, i === 4 ? 700 : 850)));
    // The newest one leaves the step no room for any other, and is on it whole.
    const { rules_content: _rules, lead_persona: _persona, ...alone } = nextAs(LATER, {}, engine).directive as Record<string, unknown>;
    const others = all.reduce((sum, text) => sum + bytes(text) + 1, 0);
    const last = kept("\u6708".repeat(Math.floor((COPILOT.limit - 1024 - 100 - (bytes(alone) - others)) / 3)));
    const carried = keptOf(nextAs(LATER, {}, engine));
    expect(carried.replies).toEqual([last]);
    const ids = namedIn(carried.note);
    expect(ids.flatMap(wordsIn)).toEqual(all.filter((_, i) => i !== 4));
    expect(carried.note.endsWith(sentence(ids, 11))).toBe(true);
    expect(carried.note).toContain("The other one there is shorter.");
  });

  // Which message is quoted: the longest one typed, never an answer from a box, and none of 30 characters or fewer.
  for (const [what, typed, start] of [
    ["30 characters are not quoted", `${"x".repeat(24)} as is`, null],
    ["31 characters are quoted whole", `${"x".repeat(25)} as is`, `${"x".repeat(25)} as is`],
    ["line breaks and the tag around pasted text are left out", `See:\r\n<pasted_content id="4f0c">\n\n${BAKERY}\n</pasted_content id="4f0c">`,
      "See: Notes from the talk with the bakery about their bread"],
    ["words written without blanks end after 60 characters", "\u6708".repeat(80), "\u6708".repeat(60)],
    ["a first word before a long address is not all that is quoted", `See https://example.com/${"x".repeat(90)}`,
      `See https://example.com/${"x".repeat(36)}`],
    ["one early blank is not where the quote ends", `Bread_orders ${"notes_of_the_talk_".repeat(6)}`,
      `Bread_orders ${"notes_of_the_talk_".repeat(2)}notes_of_th`],
    ["a message of blank lines is not the longest", [`a${"\n".repeat(400)}b`, "What the bakery said on the phone, in short."],
      "What the bakery said on the phone, in short."],
    ["a character written as two is never cut in half", `${"x".repeat(59)}\u{1F600}${"y".repeat(20)}`, "x".repeat(59)],
  ] as Array<[string, string | string[], string | null]>) {
    test(`the first words, beside longer answers from a question box: ${what}`, () => {
      opened(COMMON);
      for (const text of [typed].flat()) kept(text);
      for (let i = 1; i <= 5; i++) kept(note(`Answer ${i}.`, 5800), SESSION, true);
      const step = nextAs(LATER);
      const left = namedIn(keptOf(step).note);
      expect(left.length).toBeGreaterThan(1);
      expect(said(step)).toEqual([told(left.length, start)]);
    });
  }

  // What `leave` leaves out, and a newest message that leaves the step `room` bytes with the shorter sentence.
  const nearlyFull = (room: number, leave = () => [kept(note(BAKERY, 5800))]): string => {
    opened(COMMON);
    const left = leave();
    const { rules_content: _rules, lead_persona: _persona, ...alone } = nextAs(LATER).directive as Record<string, unknown>;
    const rest = bytes(alone) - left.reduce((sum, text) => sum + bytes(text) + 1, 0) + bytes(ONLY_THE_RECORD) - 2;
    return kept("\u6708".repeat(Math.floor((COMMON.limit - room - rest) / 3)));
  };

  // Every form of the line. How it ends hangs on the step's own note: where the newest message leaves no room for the
  // names of the files, the agent was told of none, and the step still goes out.
  for (const count of [1, 2]) {
    for (const [what, leave, start] of [
      ["typed", (i: number) => kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800)), BAKERY_START],
      ["from a question box", (i: number) => kept(note(`Answer ${i}.`, 5800), SESSION, true), null],
    ] as const) {
      for (const named of [true, false]) {
        test(`${count} left out, ${what}, with ${named ? "" : "no "}room for the names: the person is told in the words for that`, () => {
          const last = nearlyFull(named ? 400 : 120, () => Array.from({ length: count }, (_, i) => leave(i + 1)));
          types("/aidlc", LATER);
          const carried = keptOf(nextAs(LATER, CLI));
          expect(carried.replies).toEqual([last]);
          expect(namedIn(carried.note).length).toBe(named ? count : 0);
          expect(carried.note.endsWith(named ? sentence(namedIn(carried.note)) : ONLY_THE_RECORD)).toBe(true);
          expect(stop(LATER)).toBe(JSON.stringify({ systemMessage: told(count, start, named) }));
        });
      }
    }
  }

  // At the very edge: everything on record is left out and only the newest message stays, just so long that the names
  // would bring the step `over` bytes past the limit, as the engine counts it before it sends anything. The line turns there too.
  for (const over of [0, 1, 2]) {
    test(`a step that the names would bring ${over} bytes past its limit goes out ${over === 0 ? "with" : "without"} them, and the line says which`, () => {
      opened(COMMON);
      types("/aidlc", LATER);
      asked(proj, words("question", 300));
      recorded(proj, words("answer", 300));
      kept(note(BAKERY, 5800));
      // A newest message too long even beside the shorter sentence: the refusal says what the engine counted.
      const huge = kept("\u6708".repeat(7900));
      const refused = String(nextAs(LATER, CLI).directive?.message);
      const counted = Number(/it is (\d+) bytes, over its 28672-byte limit/.exec(refused)?.[1]);
      expect(counted, refused).toBeGreaterThan(COMMON.limit);
      // The next one leaves that message out too, so the names are of two files.
      const names = bytes(sentence(["0a1b2c3d", "4e5f6a7b"])) - bytes(ONLY_THE_RECORD);
      const room = COMMON.limit + over - (counted - bytes(huge) + names) - 2;
      const last = kept("\u6708".repeat(Math.floor(room / 3)) + "a".repeat(room % 3));
      const carried = keptOf(nextAs(LATER, CLI));
      expect(carried).toMatchObject({ questions: [], answers: [], replies: [last] });
      expect(carried.note.endsWith(over === 0 ? sentence(namedIn(carried.note)) : ONLY_THE_RECORD)).toBe(true);
      expect(stop(LATER)).toBe(JSON.stringify({ systemMessage: told(2, "\u6708".repeat(60), over === 0) }));
    });
  }

  test("a line the step has no room for waits for the next one that has", () => {
    opened(COMMON);
    for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
    // The step without the line, which waits for the turn's end on Claude Code's terminal, shows the room it has.
    const bare = nextAs(LATER, CLI);
    const line = told(namedIn(keptOf(bare).note).length, BAKERY_START);
    // Said once, with the order both lines ride under: a notice that leaves less than the line takes.
    const order = bytes({ change_notices: [""], change_notices_note: CHANGE_NOTICES_NOTE }) - 1;
    const other = words("This chat now works on another piece of work", COMMON.limit - 100 - bytes(bare.directive) - order);
    writeSessionSelectionNotice(proj, LATER, other);
    const first = nextAs(LATER);
    expect(first.directive?.change_notices).toEqual([other]);
    expect(namedIn(keptOf(first).note)).toEqual(namedIn(keptOf(bare).note));
    expect(said(nextAs(LATER))).toEqual([line]);
  });

  test("a step refused for its size tells nothing of what it would have gone without", () => {
    nearlyFull(120);
    writeSessionSelectionNotice(proj, LATER, words("This chat now works on another piece of work", 700));
    const step = nextAs(LATER);
    expect(step.directive?.kind, step.out).toBe("error");
    expect(step.stdout).not.toContain("What you wrote earlier");
  });

  test("with no chat to keep it for, each step carries the line", () => {
    opened(COMMON);
    for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
    for (let asked = 1; asked <= 2; asked++) {
      const step = nextAs("");
      expect(said(step)).toEqual([told(namedIn(keptOf(step).note).length, BAKERY_START)]);
    }
  });

  test("Claude Code's terminal: no step hands the agent the line; the turn's end shows it once, with the longest one's first words", () => {
    opened(COMMON);
    types("Chat");
    types(`<pasted_content id="4f0c">\n${note(BAKERY, 5800)}\n</pasted_content id="4f0c">`);
    for (let i = 2; i <= 5; i++) kept(note(`Notes from call ${i}.`, 5800));
    types("/aidlc", LATER);
    const step = nextAs(LATER, CLI);
    const left = namedIn(keptOf(step).note);
    expect(left.length).toBeGreaterThan(1);
    expect(step.stdout).not.toContain("What you wrote earlier");
    expect(stop(LATER)).toBe(JSON.stringify({ systemMessage: told(left.length, BAKERY_START) }));
    expect(stop(LATER)).toBe("");
    // The same step asked for again says nothing more.
    nextAs(LATER, CLI);
    expect(stop(LATER)).toBe("");
  });

  // Codex has cases of its own, below.
  for (const [tree, dir] of TREES.filter(([name]) => name !== "codex")) {
    test(`${tree}: the stage's own step hands the agent the line with its order, no rules part does`, () => {
      opened(COMMON);
      for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
      const step = nextAs(LATER, {}, join(REPO_ROOT, "dist", tree, dir, "tools", "aidlc-orchestrate.ts"));
      const left = namedIn(keptOf(step).note);
      expect(said(step)).toEqual([told(left.length, BAKERY_START)]);
      expect(String(step.directive?.change_notices_note)).toStartWith("Say each notice listed beside this note to the person once, as written");
      expect(JSON.stringify(step.steering)).not.toContain("What you wrote earlier");
      expect(bytes(step.directive)).toBeLessThanOrEqual(tree === "copilot" ? COPILOT.limit : COMMON.limit);
    });
  }

  // Codex's terminal draws a hook's line to the person, right under the command: this one line goes that way there,
  // and the others a hook shows on Claude Code's terminal stay on the step, as they were. Which front the chat runs in
  // is the originator on the first line of Codex's own record of the thread.
  describe("codex", () => {
    const TERMINAL = { type: "session_meta", payload: { id: LATER, originator: "codex-tui" } };
    let codexHome: string;
    afterEach(() => cleanupTestProject(codexHome));

    // The project with AI-DLC for Codex in it, five notes typed, and Codex's record of the chat that picks it up.
    const inCodex = (record: string | null): { engine: string; home: Record<string, string> } => {
      opened(COMMON);
      cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
      for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
      codexHome = createTestProject();
      if (record !== null) {
        const started = new Date(Number.parseInt(LATER.slice(0, 8) + LATER.slice(9, 13), 16));
        const two = (n: number) => String(n).padStart(2, "0");
        const day = join(codexHome, "sessions", String(started.getFullYear()), two(started.getMonth() + 1), two(started.getDate()));
        mkdirSync(day, { recursive: true });
        writeFileSync(join(day, `rollout-2025-09-16T00-00-00-${LATER}.jsonl`), `${record}\n`);
      }
      return { engine: join(proj, ".codex", "tools", "aidlc-orchestrate.ts"), home: { CODEX_HOME: codexHome } };
    };
    const adapter = (target: string, payload: Record<string, unknown>, home: Record<string, string>): string => {
      const r = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), target], {
        cwd: proj, encoding: "utf-8", env: { ...env(LATER), ...home }, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        input: JSON.stringify({ session_id: LATER, turn_id: "019eb8c0-1f54-7691-920f-c83b886b1161", cwd: proj, ...payload }),
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const afterCall = (step: ReturnType<typeof runOrchestrateNext>, call: string, home: Record<string, string>): string =>
      adapter("rebuild-stage-graph", {
        hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: call, tool_response: step.stdout,
        tool_input: { command: "bun .codex/tools/aidlc.ts engine orchestrate next" },
      }, home);

    test("in its terminal the shell hook shows the line once under the call that fetched the step, and no step has it", () => {
      const { engine, home } = inCodex(JSON.stringify(TERMINAL));
      const other = "Moved on to Feasibility, past Market Research; say so to go back.";
      expect(addPendingPersonLines(proj, LATER, [other], { tool: true })).toBe(true);
      const step = nextAs(LATER, home, engine);
      const left = namedIn(keptOf(step).note);
      expect(step.directive?.change_notices).toEqual([other]);
      expect(afterCall(step, "call_1", home)).toBe(JSON.stringify({ systemMessage: told(left.length, BAKERY_START) }));
      // Not for Codex's second delivery of that call, nor for the next call.
      expect(afterCall(step, "call_1", home)).toBe("");
      const again = nextAs(LATER, home, engine);
      expect(again.stdout).not.toContain("What you wrote earlier");
      expect(afterCall(again, "call_2", home)).toBe("");
    });

    test("in its terminal, where the shell hook did not show it, the next step hands it to the agent", () => {
      const { engine, home } = inCodex(JSON.stringify(TERMINAL));
      const step = nextAs(LATER, home, engine);
      expect(said(step)).toEqual([]);
      expect(said(nextAs(LATER, home, engine))).toEqual([told(namedIn(keptOf(step).note).length, BAKERY_START)]);
    });

    test("only the first line of the record counts: a chat begun in the terminal stays one, whatever is written after it", () => {
      const { engine, home } = inCodex(`${JSON.stringify(TERMINAL)}\n${
        JSON.stringify({ ...TERMINAL, payload: { ...TERMINAL.payload, originator: "codex_exec" } })}`);
      const step = nextAs(LATER, home, engine);
      expect(said(step)).toEqual([]);
      expect(afterCall(step, "call_1", home)).toContain("What you wrote earlier");
    });

    for (const [front, record] of [
      ["another front than its terminal", JSON.stringify({ ...TERMINAL, payload: { ...TERMINAL.payload, originator: "codex_exec" } })],
      ["a record of another thread", JSON.stringify({ ...TERMINAL, payload: { ...TERMINAL.payload, id: SESSION } })],
      ["a record that cannot be read", '{"type":"session_meta",'],
      ["no record", null],
    ] as Array<[string, string | null]>) {
      test(`${front}: the step hands the agent the line, and no hook shows it`, () => {
        const { engine, home } = inCodex(record);
        const step = nextAs(LATER, home, engine);
        expect(said(step)).toEqual([told(namedIn(keptOf(step).note).length, BAKERY_START)]);
        expect(afterCall(step, "call_1", home)).toBe("");
        expect(adapter("continue-workflow", { hook_event_name: "Stop", stop_hook_active: false }, home)).toBe("");
      });
    }
  });

  test("more left out later in the same chat says nothing new; a second chat is told once with its own number", () => {
    opened(COMMON);
    for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
    const first = nextAs(LATER);
    const before = namedIn(keptOf(first).note).length;
    expect(said(first)).toEqual([told(before, BAKERY_START)]);
    types(note("Notes from the sixth call.", 5800), LATER);
    const later = nextAs(LATER);
    const after = namedIn(keptOf(later).note).length;
    expect(after).toBeGreaterThan(before);
    expect(said(later)).toEqual([]);
    const third = nextAs("01995000-7a11-7000-8000-00000000cafe");
    expect(said(third)).toEqual([told(after, BAKERY_START)]);
  });

  // Controls.
  describe("nothing is said when nothing of theirs is left out, or nobody is there", () => {
    test("a step that fits", () => {
      opened(COMMON);
      types(note(BAKERY, 5800));
      const step = nextAs(LATER);
      expect(keptOf(step).note.endsWith("Never ask them again what they already answered.")).toBe(true);
      expect(said(step)).toEqual([]);
      types("/aidlc", LATER);
      nextAs(LATER, CLI);
      expect(stop(LATER)).toBe("");
    });

    test("only questions and answers on record were left out: the note sends the agent to the questions file alone", () => {
      opened(COMMON);
      for (let i = 1; i <= 14; i++) {
        asked(proj, words(`question ${i}`, 900));
        recorded(proj, words(`answer ${i}`, 1200));
      }
      types(note(BAKERY, 600));
      const step = nextAs(LATER);
      expect(keptOf(step).note.endsWith(ONLY_THE_RECORD)).toBe(true);
      expect(said(step)).toEqual([]);
    });

    test("a run nobody attends goes on with the stage", () => {
      opened(COMMON);
      for (let i = 1; i <= 5; i++) kept(note(i === 1 ? BAKERY : `Notes from call ${i}.`, 5800));
      const step = nextAs(LATER, { AIDLC_UNATTENDED: "1" });
      expect(keptOf(step).replies.length).toBeLessThan(5);
      expect(said(step)).toEqual([]);
    });
  });
});
