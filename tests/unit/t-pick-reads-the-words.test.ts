// covers: subcommand:aidlc-orchestrate:next, function:saveReadingQuestion
//
// t-pick-reads-the-words: in a chat where no work is selected (a teammate's
// clone, where the selection is git-ignored), the words the person typed reach
// the piece of work the agent then picks for them. Measured on Claude Code
// (5 of 5, SDK drive): `/aidlc redo reverse engineering, ...` in a clone got
// the reading step for unselected work, the agent picked the one piece
// (`next --pick`, directly or through the pick question), the engine named a
// bare `next` after the switch, and Requirements Analysis carried on: the redo
// never happened and nobody was asked. Now, whenever the reading step kept
// this chat's latest message for the piece picked, the pick step writes those
// words, exactly as kept, to a file of its own in the request folder and names
// `next --request-file <that file>` after the switch, so the words get the
// reading they get with that work selected (go on, redo, jump, start fresh, an
// answer to what is open) with no shell on the way: a line break, a quote or a
// character cmd.exe reads in the kept words comes through as kept. Parked work
// keeps its `next --resume`, with the same file after it (the resume unparks it
// first: t-resume-reads-the-words). Nothing else changes: another chat's words,
// a later message and a pick with no words before it keep the step they had.
//
// A question the picked work's record holds open at its stage (logged before
// it was shown, as the stage protocol has it, and pushed before it was
// answered) is one the clone's chat was never shown, so the bare `next` after
// the switch shows it from its row, once, before any stage work, with nothing
// new beside it; QUESTION_SHOWN then names this chat, and its next bare `next`
// is the stage. A typed `/aidlc --resume` shows it with no pick-up line. Any
// chat on the work that was never shown it, with no reply of the person's there
// since it was asked, gets it the same way: an unattended driver's, one a
// restart named anew, one whose plain reply no hook kept, and one whose answer
// is only in the questions file. A plain reply in that chat is read once as its
// possible answer, and the bare `next` after it is the stage. Another piece
// picked, a question the stage's own step asks from its file, team-owned work
// and the chat that asked it keep the stage step; a command that names no chat,
// over a question asked with no chat named, keeps the step it had.
//
// Spawns the real engine and Claude Code's own human-turn hook, as
// tests/unit/t-next-takes-the-persons-line does, and for the open question
// Kiro CLI's prompt hook and tree too.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, intentsDirOf } from "../harness/fixtures.ts";
import {
  buildState, DISPATCHER, type Directive, env, exec, LOG, next, type RunOptions, SECOND_SESSION, say, UTILITY,
} from "../harness/aidlc-input-corpus.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

const WORDS = "redo reverse engineering, the scan missed the src/legacy folder";
const PIECE = "fixture-8000000000000001";
const READING = "the person's words may ask to redo";
// The step after the switch, as the pick step names it.
const THEN = /then run `[^`]* next( --resume(?: --request-file \S+)?| --request-file \S+| -- [^`]+)?` and follow what it returns/;
const REQUEST_FILE = /^--request-file (aidlc\/\.aidlc-engine\/request-text\/[^/\s]+)$/;

/** A teammate's clone of a bug fix at Requirements Analysis: the record is there, the git-ignored selection is not. */
async function clone(state: "work-open" | "parked" | "gate-open" = "work-open"): Promise<string> {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  await buildState(proj, state);
  rmSync(join(intentsDirOf(proj, "default"), "active-intent"), { force: true });
  return proj;
}

/**
 * The person's `/aidlc <words>` (or, `asReply`, the words as a plain message), then the agent's first step: the
 * reading for work none is selected for.
 */
async function typed(proj: string, words: string, opts: RunOptions = {}, asReply = false): Promise<Directive> {
  const said = await say(proj, asReply ? words : `/aidlc ${words}`, "claude", opts);
  expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
  const { directive, out } = await next(proj, [words], opts);
  expect(directive?.kind, out).toBe("print");
  expect(String(directive?.message), out).toContain("none is selected in this chat");
  return directive!;
}

/** The step after the switch the pick step names: "" for a bare `next`. */
function stepAfterSwitch(d: Directive | null): string {
  const message = String(d?.message ?? "");
  expect(message).toContain(`intent switch ${PIECE}`);
  const then = THEN.exec(message);
  expect(then, message).not.toBeNull();
  return then?.[1]?.trim() ?? "";
}

/** The file the step after the switch reads the words from, and what it holds. */
function carried(proj: string, step: string): { file: string; words: string } {
  const file = REQUEST_FILE.exec(step)?.[1];
  expect(file, step).toBeDefined();
  return { file: file!, words: readFileSync(join(proj, file!), "utf-8") };
}

function questionTexts(proj: string): string[] {
  const dir = join(proj, "aidlc", ".aidlc-engine", "sessions", "questions");
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".json"))
      .map((name) => (JSON.parse(readFileSync(join(dir, name), "utf-8")) as { text: string }).text)
    : [];
}

async function switchTo(proj: string, opts: RunOptions = {}): Promise<void> {
  const r = await exec([process.execPath, DISPATCHER, "engine", "intent", "switch", PIECE, "--project-dir", proj], {
    cwd: proj, env: env(proj, opts),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

// A message keeps whole seconds; a reply comes in a later one, as a person's does.
const laterSecond = (): Promise<void> => Bun.sleep(1100);

/** The record's audit rows, every shard. */
const auditRows = (proj: string): number => readAuditShardEvents(proj).length;

describe("the words that led to a pick are read against the piece picked", () => {
  test("the reading step's own pick: after the switch, their words get the reading the selected work gives", async () => {
    const proj = await clone();
    await typed(proj, WORDS);
    const picked = await next(proj, ["--pick", PIECE]);
    const { file, words } = carried(proj, stepAfterSwitch(picked.directive));
    expect(words).toBe(WORDS);
    await switchTo(proj);
    const rows = auditRows(proj);
    const read = await next(proj, ["--request-file", file]);
    expect(read.directive?.kind, read.out).toBe("print");
    expect(String(read.directive?.message), read.out).toContain(READING);
    expect(String(read.directive?.message), read.out).toContain('Work is in progress on "Todo app bug fix"');
    // Reading the words again records nothing of theirs a second time.
    expect(auditRows(proj)).toBe(rows);
    // The file is spent once read.
    expect(existsSync(join(proj, file))).toBe(false);
    // Their line is not taken a third time: the bare `next` after the reading is the work's own step.
    const goOn = await next(proj, []);
    expect(goOn.directive?.kind, goOn.out).toBe("run-stage");
  });

  test("through the pick question the agent answered in the same turn: the same words come back", async () => {
    const proj = await clone();
    await typed(proj, WORDS);
    const ask = await next(proj, []);
    expect(ask.directive?.ask_type, ask.out).toBe("intent-pick");
    const command = (ask.directive?.select_commands as Array<{ selector: string; command: string }>)[0];
    expect(command.selector).toBe(PIECE);
    const picked = await next(proj, command.command.replace(/^.* next /, "").split(" "));
    expect(carried(proj, stepAfterSwitch(picked.directive)).words, picked.out).toBe(WORDS);
  });

  // Measured on Claude Code 2.1.310: the agent put their words after the name, and the refusal of that command
  // ended the turn with the redo undone. The engine's own copy is what rides on.
  // The same on the SDK drive at 0ad35724f: after the reading step's request print, the agent added that print's
  // `--request <id>` after the name and stopped at the refusal.
  test("the agent adds their words, or the reading step's request id, after the name: the same step, never a refusal", async () => {
    const proj = await clone();
    const reading = await typed(proj, WORDS);
    const id = /next --request ([0-9a-f]{8})/.exec(String(reading.message))?.[1];
    expect(id).toBeDefined();
    for (const tail of [[WORDS], ["--", WORDS], ["redo", "it"], ["--request", id!]]) {
      const picked = await next(proj, ["--pick", PIECE, ...tail]);
      expect(picked.directive?.kind, picked.out).toBe("print");
      expect(carried(proj, stepAfterSwitch(picked.directive)).words, picked.out).toBe(WORDS);
    }
    // A flag after the name is still the agent's slip, named to it.
    const flagged = await next(proj, ["--pick", PIECE, "--scope", "bugfix"]);
    expect(flagged.directive?.kind, flagged.out).toBe("error");
  });

  // Quotes, an apostrophe, the characters cmd.exe reads, and a line break: the words the reading kept are the words
  // the picked work reads, character for character. Said as a plain message, so the agent's exact copy is the one
  // kept (an `/aidlc` line's words are the engine's own parse of that line, its quotes read as quoting).
  for (const [label, words] of [
    ["quotes and an apostrophe", `redo reverse engineering, the "legacy" scan missed Sam's folder`],
    ["cmd.exe's characters", "redo reverse engineering: src/legacy & src/old at 100% <both> | ^now"],
    ["a line break", "redo reverse engineering\nthe scan missed the src/legacy folder"],
  ] as const) {
    test(`words with ${label} reach the picked work as typed`, async () => {
      const proj = await clone();
      await typed(proj, words, {}, true);
      expect(questionTexts(proj)).toEqual([words]);
      const picked = await next(proj, ["--pick", PIECE]);
      const kept = carried(proj, stepAfterSwitch(picked.directive));
      expect(kept.words).toBe(words);
      await switchTo(proj);
      const read = await next(proj, ["--request-file", kept.file]);
      expect(String(read.directive?.message), read.out).toContain(READING);
      expect(questionTexts(proj).filter((text) => text === words).length).toBe(2);
    });
  }

  test("parked work picked that way picks up through --resume, the words after it", async () => {
    // Parked in another chat; this one never joined it.
    const proj = await clone("parked");
    const here: RunOptions = { session: SECOND_SESSION };
    await typed(proj, WORDS, here);
    const picked = await next(proj, ["--pick", PIECE], here);
    const step = stepAfterSwitch(picked.directive);
    expect(step, picked.out).toStartWith("--resume --request-file ");
    expect(carried(proj, step.replace(/^--resume /, "")).words).toBe(WORDS);
  });

  test("parked work picked with no words before it picks up through a bare --resume", async () => {
    const proj = await clone("parked");
    const here: RunOptions = { session: SECOND_SESSION };
    await say(proj, "/aidlc", "claude", here);
    const picked = await next(proj, ["--pick", PIECE], here);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("--resume");
  });
});

// A fresh clone at a stage gate (shown in another chat), the person's `/aidlc approve`: the pick hands it to the
// gate's own reading; whether it counts as their approval stays the gate's rule.
describe("an approval typed before the pick gets the gate's reading", () => {
  const GATE = 'Stage "requirements-analysis" is waiting for the person\'s approval';
  test("the agent picks in the same turn: after the switch, the gate's reading of their word", async () => {
    const proj = await clone("gate-open");
    const here: RunOptions = { session: SECOND_SESSION };
    await typed(proj, "approve", here);
    const picked = await next(proj, ["--pick", PIECE], here);
    const kept = carried(proj, stepAfterSwitch(picked.directive));
    expect(kept.words).toBe("approve");
    await switchTo(proj, here);
    const read = await next(proj, ["--request-file", kept.file], here);
    expect(String(read.directive?.message), read.out).toContain(GATE);
  });

  test("the person picks in a new message: the gate is shown again, as it was", async () => {
    const proj = await clone("gate-open");
    const here: RunOptions = { session: SECOND_SESSION };
    await typed(proj, "approve", here);
    const ask = await next(proj, [], here);
    expect(ask.directive?.ask_type, ask.out).toBe("intent-pick");
    await laterSecond();
    await say(proj, "1", "claude", here);
    const picked = await next(proj, ["--pick", PIECE], here);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("");
  });
});

describe("a pick with no words of this message before it keeps the bare next", () => {
  test("the person answers the pick question in a new message: their earlier words are not this message's", async () => {
    const proj = await clone();
    await typed(proj, WORDS);
    const ask = await next(proj, []);
    expect(ask.directive?.ask_type, ask.out).toBe("intent-pick");
    await laterSecond();
    await say(proj, "1", "claude");
    const picked = await next(proj, ["--pick", PIECE]);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("");
  });

  test("words typed in another chat are not this chat's", async () => {
    const proj = await clone();
    await typed(proj, WORDS);
    const other: RunOptions = { session: SECOND_SESSION };
    await say(proj, "/aidlc", "claude", other);
    const picked = await next(proj, ["--pick", PIECE], other);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("");
  });

  test("the pick question for `/aidlc` alone", async () => {
    const proj = await clone();
    await say(proj, "/aidlc", "claude");
    const picked = await next(proj, ["--pick", PIECE]);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("");
  });

  // The where-does-it-go question comes before the plan offer, or after the person went ahead with a plan; either
  // way its answer is a later message of theirs.
  test("the where-does-it-go question's own answer, after the person answered in a later message", async () => {
    const proj = await clone();
    const reading = await typed(proj, WORDS);
    const id = /next --request ([0-9a-f]{8})/.exec(String(reading.message))?.[1];
    expect(id).toBeDefined();
    let routing = await next(proj, ["--propose", "bugfix", "--request", id!]);
    if (routing.directive?.ask_type === "scope-confirm") {
      await laterSecond();
      await say(proj, "go ahead", "claude");
      routing = await next(proj, String(routing.directive?.confirm_command).replace(/^.* next /, "").split(" "));
    }
    expect(routing.directive?.ask_type, routing.out).toBe("new-work-routing");
    await laterSecond();
    await say(proj, "1", "claude");
    const part = (routing.directive?.choices as Array<{ label: string; command?: string }>)
      .find((choice) => choice.label === "Part of the work in progress");
    expect(part?.command, routing.out).toContain(`next --pick ${PIECE}`);
    const picked = await next(proj, ["--pick", PIECE]);
    expect(stepAfterSwitch(picked.directive), picked.out).toBe("");
  });
});

const QUESTION = "Should a blank title be refused, or saved as Untitled?";
const CHOICES = ["Refuse it", "Save it as Untitled", "Decide later"];
const PICK_UP = "Picking up where we left off";
const SHOWN_AGAIN = "has a question you asked that the person has not answered yet";
type Tree = "claude" | "kiro";
const toolsOf = (proj: string, tree: Tree): string => (tree === "kiro" ? join(proj, ".kiro", "tools") : join(AIDLC_SRC, "tools"));
const MATE: RunOptions = { session: SECOND_SESSION };
// The teammate's chat once a restart named it anew, as a host that names a chat from the process tree does.
const RENAMED: RunOptions = { session: "01995000-7a11-7000-8000-00000000d0a1" };

/** `next` as the agent runs it in that tree, its rules parts continued to the step they lead to. */
async function nextIn(proj: string, tree: Tree, args: string[], opts: RunOptions = MATE): Promise<Directive> {
  let command = ["next", "--project-dir", proj, ...args];
  for (let parts = 0; parts < 20; parts++) {
    const r = await exec([process.execPath, join(toolsOf(proj, tree), "aidlc-orchestrate.ts"), ...command], {
      cwd: proj, env: env(proj, opts),
    });
    const d = JSON.parse(r.stdout.trim()) as Directive;
    if (d.kind !== "load-steering" || typeof d.receipt !== "string") return d;
    command = ["continue", d.receipt, "--project-dir", proj];
  }
  throw new Error("the rules parts did not end");
}

async function switchIn(proj: string, tree: Tree, record: string, opts: RunOptions = MATE): Promise<void> {
  const r = await exec([process.execPath, join(toolsOf(proj, tree), "aidlc.ts"), "engine", "intent", "switch", record, "--project-dir", proj], {
    cwd: proj, env: env(proj, opts),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

/** What the person is told with a step: its narration and its notices. */
const personLines = (d: Directive): string =>
  [d.narration, ...((d.change_notices as unknown[] | undefined) ?? [])].filter(Boolean).join(" | ");

/**
 * A teammate's clone of the bug fix at Requirements Analysis whose question was logged, as the stage protocol logs
 * it before showing it, and pushed before it was answered; `second` makes another piece of work after it.
 */
async function cloneWithQuestion(second = false): Promise<string> {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  await buildState(proj, "work-open");
  appendAuditEntry("STAGE_STARTED", { Stage: "requirements-analysis" }, proj);
  expect((await say(proj, "/aidlc", "claude")).status).toBe(0);
  const asked = await exec([process.execPath, LOG, "decision", "--stage", "requirements-analysis", "--decision", QUESTION,
    "--options", CHOICES.join(","), "--project-dir", proj], { cwd: proj, env: env(proj) });
  expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
  if (second) {
    const made = await exec([process.execPath, UTILITY, "intent-create", "--scope", "bugfix", "--arguments",
      "fix the login timeout", "--label", "auth", "--project-dir", proj], { cwd: proj, env: { ...process.env } });
    expect(made.status, `${made.stdout}${made.stderr}`).toBe(0);
  }
  rmSync(join(intentsDirOf(proj, "default"), "active-intent"), { force: true });
  return proj;
}

/** `/aidlc`, the pick question, the person's pick of `record` in a later message: the step after the switch. */
async function pickedByNumber(proj: string, tree: Tree, record: string): Promise<string> {
  expect((await say(proj, "/aidlc", tree, MATE)).status).toBe(0);
  const ask = await nextIn(proj, tree, []);
  expect(ask.ask_type, JSON.stringify(ask).slice(0, 300)).toBe("intent-pick");
  await laterSecond();
  expect((await say(proj, "1", tree, MATE)).status).toBe(0);
  const picked = await nextIn(proj, tree, ["--pick", record]);
  const message = String(picked.message ?? "");
  expect(message).toContain(`intent switch ${record}`);
  return /then run `[^`]* next((?: [^`]+)?)` and follow what it returns/.exec(message)?.[1]?.trim() ?? "missing";
}

/** The step that shows the open question again: its words and choices, the turn ending, no pick-up line beside it. */
function expectQuestionAlone(d: Directive): void {
  const message = String(d.message ?? "");
  expect(d.kind, JSON.stringify(d).slice(0, 400)).toBe("print");
  expect(message).toContain(SHOWN_AGAIN);
  expect(message).toContain(`"${QUESTION}"`);
  for (const choice of CHOICES) expect(message).toContain(`"${choice}"`);
  expect(message).toContain("end your turn");
  expect(personLines(d)).not.toContain(PICK_UP);
}

function expectStage(d: Directive): void {
  expect(d.kind, JSON.stringify(d).slice(0, 400)).toBe("run-stage");
  expect(String(d.message ?? "")).not.toContain(SHOWN_AGAIN);
}

describe("a question the record holds open is shown once to a chat that never saw it", () => {
  for (const tree of ["claude", "kiro"] as Tree[]) {
    test(`${tree}: picked by its number: the bare next after the switch shows it once, then the stage`, async () => {
      const proj = await cloneWithQuestion();
      // The pick step is the one a pick with no words always had.
      expect(await pickedByNumber(proj, tree, PIECE)).toBe("");
      await switchIn(proj, tree, PIECE);
      expectQuestionAlone(await nextIn(proj, tree, []));
      expectStage(await nextIn(proj, tree, []));
    });

    test(`${tree}: two pieces: the picked one's question, and the other piece's own stage`, async () => {
      const withQuestion = await cloneWithQuestion(true);
      expect(await pickedByNumber(withQuestion, tree, PIECE)).toBe("");
      await switchIn(withQuestion, tree, PIECE);
      expectQuestionAlone(await nextIn(withQuestion, tree, []));

      const other = await cloneWithQuestion(true);
      const auth = readdirSync(intentsDirOf(other, "default")).find((name) => /-auth$/.test(name));
      expect(auth).toBeDefined();
      expect(await pickedByNumber(other, tree, auth!)).toBe("");
      await switchIn(other, tree, auth!);
      const step = await nextIn(other, tree, []);
      expectStage(step);
      expect(JSON.stringify(step)).not.toContain(QUESTION);
    });

    test(`${tree}: a typed --resume that picks the work up shows it with no pick-up line`, async () => {
      const proj = await cloneWithQuestion();
      const said = await say(proj, "/aidlc --resume", tree, MATE);
      expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
      // Kiro's prompt hook runs this first `next` itself and hands the agent its reply.
      const relayed = /--- DIRECTIVE ---\n([\s\S]*?)\n--- END DIRECTIVE ---/.exec(said.stdout)?.[1];
      if (tree === "kiro") expect(relayed, said.stdout).toBeDefined();
      const picked = relayed === undefined ? await nextIn(proj, tree, ["--resume"]) : (JSON.parse(relayed) as Directive);
      expect(String(picked.narration)).toStartWith("Picked up `fixture`");
      expect(String(picked.message)).toMatch(/then run `[^`]* next --resume` and follow what it returns/);
      await switchIn(proj, tree, PIECE);
      expectQuestionAlone(await nextIn(proj, tree, ["--resume"]));
    });
  }

  test("claude: once answered, the work goes on and the question is not put again", async () => {
    const proj = await cloneWithQuestion();
    expect(await pickedByNumber(proj, "claude", PIECE)).toBe("");
    await switchIn(proj, "claude", PIECE);
    expectQuestionAlone(await nextIn(proj, "claude", []));
    await laterSecond();
    const reply = "Refuse it, a blank title should never be saved";
    expect((await say(proj, reply, "claude", MATE)).status).toBe(0);
    const answered = await exec([process.execPath, LOG, "answer", "--stage", "requirements-analysis", "--details", "Refuse it",
      "--project-dir", proj], { cwd: proj, env: env(proj, MATE) });
    expect(answered.status, `${answered.stdout}${answered.stderr}`).toBe(0);
    const rows = readAuditShardEvents(proj).filter((row) => row.event === "QUESTION_ANSWERED");
    expect(rows.map((row) => auditBlockField(row.block, "Person Reply"))).toEqual([reply]);
    for (const args of [[], ["--resume"]]) expectStage(await nextIn(proj, "claude", args));
  });

  // What else a bare `next` in a chat that was never shown the question meets, one case each.
  test("claude: an unattended driver's chat that never saw it stops at it", async () => {
    const proj = await cloneWithQuestion();
    const driver: RunOptions = { session: SECOND_SESSION, env: { AIDLC_UNATTENDED: "1" } };
    await switchIn(proj, "claude", PIECE, driver);
    expectQuestionAlone(await nextIn(proj, "claude", [], driver));
  });

  test("claude: a chat a restart named anew is shown it once more while it is unanswered", async () => {
    const proj = await cloneWithQuestion();
    await switchIn(proj, "claude", PIECE);
    expectQuestionAlone(await nextIn(proj, "claude", []));
    expectStage(await nextIn(proj, "claude", []));
    expectQuestionAlone(await nextIn(proj, "claude", [], RENAMED));
    expectStage(await nextIn(proj, "claude", [], RENAMED));
  });

  test("claude: hooks off, a plain reply no hook kept, then a bare next: the question is shown", async () => {
    // No prompt hook runs: the chat has no message of the person's on record, only the agent's bare `next`.
    const proj = await cloneWithQuestion();
    await switchIn(proj, "claude", PIECE);
    expectQuestionAlone(await nextIn(proj, "claude", []));
  });

  // Their plain reply in this chat is read once as the question's possible answer; when the agent goes on without
  // recording it, the next bare `next` is the work in hand, never the question asked again.
  test("claude: a plain reply in a chat that never saw it is read once, and the next bare next is the stage", async () => {
    const proj = await cloneWithQuestion();
    await switchIn(proj, "claude", PIECE);
    await laterSecond();
    expect((await say(proj, "refuse it, a blank title should never be saved", "claude", MATE)).status).toBe(0);
    const read = await nextIn(proj, "claude", []);
    expect(read.kind, JSON.stringify(read).slice(0, 400)).toBe("print");
    expect(String(read.message)).toContain("Read their reply.");
    expectStage(await nextIn(proj, "claude", []));
  });

  test("claude: an answer written only in the questions file, with no answer row: the question is shown, as a resume shows it", async () => {
    const proj = await cloneWithQuestion();
    const dir = join(intentsDirOf(proj, "default"), PIECE, "inception", "requirements-analysis");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "requirements-analysis-questions.md"), `# Questions\n\n## Q1\n\n${QUESTION}\n\n[Answer]: Refuse it\n`, "utf-8");
    await switchIn(proj, "claude", PIECE);
    expectQuestionAlone(await nextIn(proj, "claude", []));
  });

  test("claude: the chat that asked it keeps the stage step on a bare next", async () => {
    const proj = await cloneWithQuestion();
    const asker: RunOptions = {};
    await switchIn(proj, "claude", PIECE, asker);
    expectStage(await nextIn(proj, "claude", [], asker));
  });

  test("claude: a question the stage's questions file still holds blank keeps the stage step", async () => {
    const proj = await cloneWithQuestion();
    const dir = join(intentsDirOf(proj, "default"), PIECE, "inception", "requirements-analysis");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "requirements-analysis-questions.md"), `# Questions\n\n## Q1\n\n${QUESTION}\n\n[Answer]: \n`, "utf-8");
    await switchIn(proj, "claude", PIECE);
    expectStage(await nextIn(proj, "claude", []));
  });

  // With no chat named on either side (no hook, no host variable), every command reads the question as shown, so a
  // bare `next` keeps the step it had (here the hooks step, as no hook ever ran).
  test("claude: a command that names no chat keeps the step it had", async () => {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    await buildState(proj, "work-open");
    appendAuditEntry("STAGE_STARTED", { Stage: "requirements-analysis" }, proj);
    const noChat = env(proj);
    for (const key of ["AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "KIRO_SESSION_ID"]) {
      delete noChat[key];
    }
    const run = (tool: string, args: string[]) =>
      exec([process.execPath, join(AIDLC_SRC, "tools", tool), ...args, "--project-dir", proj], { cwd: proj, env: noChat });
    const asked = await run("aidlc-log.ts", ["decision", "--stage", "requirements-analysis", "--decision", QUESTION,
      "--options", CHOICES.join(",")]);
    expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
    rmSync(join(intentsDirOf(proj, "default"), "active-intent"), { force: true });
    const switched = await run("aidlc.ts", ["engine", "intent", "switch", PIECE]);
    expect(switched.status, `${switched.stdout}${switched.stderr}`).toBe(0);
    let step = await run("aidlc-orchestrate.ts", ["next"]);
    for (let parts = 0; parts < 20 && (JSON.parse(step.stdout.trim()) as Directive).kind === "load-steering"; parts++) {
      step = await run("aidlc-orchestrate.ts", ["continue", String((JSON.parse(step.stdout.trim()) as Directive).receipt)]);
    }
    expect(String((JSON.parse(step.stdout.trim()) as Directive).message ?? ""), step.stdout).not.toContain(SHOWN_AGAIN);
  });

  test("claude: team-owned work keeps the stage step", async () => {
    const proj = await cloneWithQuestion();
    const state = join(intentsDirOf(proj, "default"), PIECE, "aidlc-state.md");
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^(- \*\*Current Stage\*\*:.*)$/m, "$1\n- **Unit Ownership**: team"));
    await switchIn(proj, "claude", PIECE);
    const step = await nextIn(proj, "claude", []);
    expect(String(step.message ?? "")).not.toContain(SHOWN_AGAIN);
  });
});
