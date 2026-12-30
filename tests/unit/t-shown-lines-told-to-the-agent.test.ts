// covers: function:changeShownPersonLines, function:markedLinesMessage, audit:HUMAN_TURN
//
// In Claude Code's terminal a hook shows the person some of AI-DLC's lines itself and the agent is handed nothing, so
// the agent that read "yes, fix them" did not know which line it answered (seen on Claude Code 2.1.358: 0 of 3 points
// fixed in 3 of 3 chats). A line shown is kept beside the chat's heard lines until the person's next message, and the
// message hook hands it to the agent then, as it was shown, and tells it to act on the line only where that message asks
// for it. A line shown again after that is handed again with the message that follows.
//
// Mechanism: cli. Lines are kept as their writers keep them, shown by the shipped shell and Stop hooks, and the
// person's message comes through the shipped human-turn hook. A gate's box is t-gate-notice-in-box's.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AIDLC_SRC, seededStateFile } from "../harness/fixtures.ts";
import {
  atStage, chatEnv, completes, drop, FIRST, HERE, hook, logged, MAJOR, movesOn, next, notices, proj, project, reviewPass, run,
  SECOND, SESSION, shellHook, shows, SLUG, stopHook, TERMINAL, tick,
} from "../harness/review-points-run.ts";
import { oneLine } from "../harness/review-points-words.ts";
import { addPendingPersonLines, auditBlockField, findStageBySlug, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  chatsThatHeard, markPersonLinesHeard, MESSAGES_LEFT_OUT_LEAD, pendingPersonLines, personLineHeard, sessionRecordPath,
} from "../../dist/claude/.claude/tools/aidlc-record-core.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
afterEach(drop);

const OTHER = "01995000-7a11-7000-8000-000000004199";
const MOVED = "Moved to NFR Requirements; skipped NFR Design. You can go back to NFR Design any time.";
const LANDED = "Landed Unit beta with src/shared.ts settled by hand against what was already on main. " +
  "`git revert 1234567` undoes the landing.";
const CLOSED = "The plan of checkout in checkout-api was closed by lead, and this build is still here: carry it on, or tell me " +
  "and I will hand it back.";

const terminal = (chat = SESSION, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
  chatEnv({ ...TERMINAL, AIDLC_SESSION_OVERRIDE: chat, ...more });

// What a hook's answer hands the agent; "" when it hands nothing.
function handedBy(out: string): string {
  if (out === "") return "";
  const said = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
  return said.hookSpecificOutput?.additionalContext ?? "";
}
// The person types `prompt`: what the agent is handed with it.
const types = (prompt: string, env = terminal(), more: Record<string, unknown> = {}): string =>
  handedBy(hook(proj, "record-human-turn", { hook_event_name: "UserPromptSubmit", prompt, ...more }, env));
// The person answers a question box of the agent's, or (null) it runs out.
function answersBox(question: string, answer: string | null, env = terminal()): string {
  const questions = [{ question, header: "Next", multiSelect: false, options: [{ label: "Ten" }, { label: "Twenty" }] }];
  return handedBy(hook(proj, "record-human-turn", {
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions },
    tool_response: answer === null ? { answers: {}, afkTimeoutMs: 60000 } : { questions, answers: { [question]: answer } },
  }, env));
}
const messageId = (): string => {
  const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  return auditBlockField(turn!.block, "Message Id") ?? "";
};
const idNote = (): string => `This message of the person's is on record as ${messageId()}: a decision you record from it can ` +
  `name it with --message ${messageId()}.`;
const told = (...lines: string[]): string => lines.length === 1
  ? `Before this message AI-DLC itself showed the person this line:\n${lines[0]}\n` +
    "Their message may answer it. This line was shown to the person already; act on it only where their message asks for that."
  : `Before this message AI-DLC itself showed the person these lines:\n${lines.join("\n")}\n` +
    "Their message may answer them. These lines were shown to the person already; act on them only where their message asks for that.";
const TOLD = "AI-DLC itself showed the person";

const path = (chat = SESSION): string => `${sessionRecordPath(proj, chat)}.person-lines`;
const said = (chat = SESSION): string[] => existsSync(path(chat)) ? (JSON.parse(readFileSync(path(chat), "utf-8")) as { said: string[] }).said : [];

// Work the chat takes part in, in the terminal.
function work(): void {
  project();
  types("carry on");
  next(proj, terminal());
}
// A line shown under a shell call, and one shown as the turn ends.
function shownUnderACall(...lines: string[]): void {
  expect(addPendingPersonLines(proj, SESSION, lines, { tool: true })).toBe(true);
  expect(shellHook(proj)).toBe(shows(lines.join("\n")));
}
function shownAsTheTurnEnds(line: string): void {
  expect(addPendingPersonLines(proj, SESSION, [line], { forReply: true })).toBe(true);
  expect(stopHook(proj)).toBe(shows(line));
}

describe("t-shown-lines-told-to-the-agent: with the person's next message the agent hears which lines AI-DLC showed them", () => {
  test("a line the hook showed under the call: the next message hands it, letter for letter, after the note on the message's number, and the one after hands nothing", () => {
    work();
    shownUnderACall(MOVED);
    const rows = readAuditShardEvents(proj).length;
    expect(types("no, go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
    // The audit holds the person's message as before, and nothing of the lines.
    expect(readAuditShardEvents(proj).slice(rows).map((row) => row.event)).toEqual(["HUMAN_TURN"]);
    expect(types("thanks")).toBe(idNote());
    expect(said()).toEqual([]);
  });

  test("what the rest of the turn writes to the same record leaves it there: a later step, a heard line, a line that still waits", () => {
    work();
    shownUnderACall(MOVED);
    expect(addPendingPersonLines(proj, SESSION, ["A line for the next step."])).toBe(true);
    expect(notices(next(proj, terminal()))).toContain("A line for the next step.");
    markPersonLinesHeard(proj, SESSION, ["A line heard here."]);
    expect(addPendingPersonLines(proj, SESSION, [LANDED], { forReply: true })).toBe(true);
    expect(types("go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
    expect(said()).toEqual(["A line heard here."]);
    expect(pendingPersonLines(proj, SESSION).lines).toEqual([LANDED]);
  });

  test("beside the note on a review with no verdict: after it, and the oldest lines give way for it", () => {
    work();
    atStage();
    const asked = run(join(AIDLC_SRC, "tools", "aidlc-log.ts"), ["review", "--stage", SLUG, "--reviewer", findStageBySlug(SLUG)!.reviewer!,
      "--unit", FIRST, "--iteration", "1"], proj, terminal());
    expect(asked.rc, asked.out).toBe(0);
    const review = types("go on").slice(idNote().length);
    expect(review).toStartWith("\n");
    shownUnderACall(MOVED);
    expect(types("go back to it")).toBe(`${idNote()}${review}\n${told(MOVED)}`);
    // The two that fit without that note do not fit beside it.
    const each = Math.floor((9_500 - idNote().length - told("", "").length - 1) / 2);
    const long = ["a", "b"].map((letter) => letter.repeat(each));
    for (const line of long) shownUnderACall(line);
    expect(types("go on")).toBe(`${idNote()}${review}\n${told(long[1]!)}`);
  });

  test("several shown lines: in the order shown, in the words for several", () => {
    work();
    shownUnderACall(MOVED);
    shownAsTheTurnEnds(LANDED);
    shownAsTheTurnEnds(CLOSED);
    expect(types("yes, hand it back")).toBe(`${idNote()}\n${told(MOVED, LANDED, CLOSED)}`);
    expect(types("thanks")).toBe(idNote());
  });

  test("a line shown as the turn ended is handed with the next message", () => {
    work();
    shownAsTheTurnEnds(LANDED);
    expect(types("undo that")).toBe(`${idNote()}\n${told(LANDED)}`);
  });

  test("shown a second time before the person writes: handed once, in its last place", () => {
    work();
    shownUnderACall(MOVED);
    shownAsTheTurnEnds(LANDED);
    shownUnderACall(MOVED);
    expect(types("go back to it")).toBe(`${idNote()}\n${told(LANDED, MOVED)}`);
  });

  test("an answer in a question box hands it too, as the hook answers for a box", () => {
    work();
    shownUnderACall(MOVED);
    expect(answersBox("Which limit do you want?", "neither, go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
    expect(types("thanks")).toBe(idNote());
  });

  test("the line on open review points: shown in a new chat, handed there with the answer, and said in no chat after it", () => {
    project();
    types("carry on");
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    completes(HERE, terminal());
    const line = oneLine(proj, HERE, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1);
    movesOn(SECOND, terminal());
    expect(stopHook(proj)).toBe(shows(line));
    expect(types("yes, fix them")).toBe(`${idNote()}\n${told(line)}`);
    // The new chat: once more, shown and handed; its mark that the line was heard stays.
    tick();
    hook(proj, "session-start", { hook_event_name: "SessionStart", source: "startup" }, terminal(OTHER));
    types("carry on", terminal(OTHER));
    next(proj, terminal(OTHER));
    logged(proj, terminal(OTHER));
    expect(shellHook(proj, { ...TERMINAL, AIDLC_SESSION_OVERRIDE: OTHER })).toBe(shows(line));
    expect(types("yes", terminal(OTHER))).toBe(`${idNote()}\n${told(line)}`);
    expect(said(OTHER)).toEqual([line]);
    const third = "01995000-7a11-7000-8000-000000004200";
    tick();
    hook(proj, "session-start", { hook_event_name: "SessionStart", source: "startup" }, terminal(third));
    types("carry on", terminal(third));
    next(proj, terminal(third));
    logged(proj, terminal(third));
    expect(shellHook(proj, { ...TERMINAL, AIDLC_SESSION_OVERRIDE: third })).toBe("");
  });

  test("a line shown is no heard line: neither for the chat nor for the readers of every chat's record", () => {
    work();
    shownUnderACall(MOVED);
    expect(personLineHeard(proj, SESSION, MOVED)).toBe(false);
    expect(chatsThatHeard(proj, (line) => line.includes("Moved to NFR Requirements"))).toEqual([]);
  });

  // A heard line pushed off the list is said once more, as with twenty heard lines before.
  test("the list of heard and shown lines keeps its newest twenty, a shown line among them", () => {
    work();
    const heard = Array.from({ length: 20 }, (_, i) => `Heard line ${i + 1}.`);
    markPersonLinesHeard(proj, SESSION, heard);
    shownUnderACall(MOVED);
    expect(said()).toHaveLength(20);
    expect(personLineHeard(proj, SESSION, heard[0]!)).toBe(false);
    expect(personLineHeard(proj, SESSION, heard[1]!)).toBe(true);
    expect(types("go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
    expect(said()).toEqual(heard.slice(1));
  });

  test("work that finished in that turn: the line is handed with the next message, and off the list", () => {
    work();
    shownAsTheTurnEnds(LANDED);
    const state = seededStateFile(proj);
    writeFileSync(state, readFileSync(state, "utf-8").replace("- **Status**: Running", "- **Status**: Completed"));
    const handed = types("undo that");
    expect(handed).toContain("is on record as ");
    expect(handed.endsWith(`\n${told(LANDED)}`), handed).toBe(true);
    expect(types("thanks")).not.toContain(TOLD);
    expect(said()).toEqual([]);
  });

  test("too long for one answer: the oldest are left out, each line whole or not at all, and none comes later", () => {
    work();
    const long = ["first", "second", "third"].map((name) => `The ${name} line. ${name[0]!.repeat(4000)}`);
    for (const line of long) shownUnderACall(line);
    const handed = types("go on");
    expect(handed).toBe(`${idNote()}\n${told(long[1]!, long[2]!)}`);
    expect(handed.length).toBeLessThanOrEqual(9_500);
    expect(types("thanks")).toBe(idNote());
  });

  test("on Codex's terminal the one line its hook shows is handed the same way", () => {
    work();
    const codex = { ...TERMINAL, AIDLC_HARNESS_NAME: "codex" };
    const line = `${MESSAGES_LEFT_OUT_LEAD}3 messages before the last are in the work's record.`;
    expect(addPendingPersonLines(proj, SESSION, [line], { tool: true })).toBe(true);
    expect(shellHook(proj, codex)).toBe(shows(line));
    expect(types("read them", terminal(SESSION, codex))).toBe(`${idNote()}\n${told(line)}`);
  });
});

describe("t-shown-lines-told-to-the-agent: no note, and the line stays for the person's next real message", () => {
  for (const [name, comes] of [
    ["a message that is only a command", () => types("/aidlc")],
    ["a turn the host started", () => types("a helper finished", terminal(), { origin: { kind: "host", reason: "task notification", source: "record" } })],
    ["a box nobody answered", () => answersBox("Which limit do you want?", null)],
    ["a host that may show the hook's answer to the person", () => types("go on", terminal(), { context_may_reach_person: true })],
  ] as Array<[string, () => string]>) {
    test(name, () => {
      work();
      shownUnderACall(MOVED);
      expect(comes()).not.toContain(TOLD);
      expect(types("go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
    });
  }
});

describe("t-shown-lines-told-to-the-agent: nothing is handed where nothing was shown", () => {
  test("nothing shown: the hook's answer is the note on the message's number alone", () => {
    work();
    expect(types("go on")).toBe(idNote());
    expect(existsSync(path())).toBe(false);
  });

  test("a line still waiting, shown by nobody, is not handed", () => {
    work();
    expect(addPendingPersonLines(proj, SESSION, [LANDED], { forReply: true })).toBe(true);
    expect(types("go on")).toBe(idNote());
    expect(pendingPersonLines(proj, SESSION).lines).toEqual([LANDED]);
  });

  test("another chat's message hands nothing of it", () => {
    work();
    shownUnderACall(MOVED);
    expect(types("carry on", terminal(OTHER))).not.toContain(TOLD);
    expect(types("go back to it")).toBe(`${idNote()}\n${told(MOVED)}`);
  });

  test("the chat turned to other work after it was shown: nothing is handed", () => {
    work();
    shownUnderACall(MOVED);
    if (existsSync(path())) writeFileSync(path(), JSON.stringify({ ...JSON.parse(readFileSync(path(), "utf-8")), work: "default/other-work" }));
    expect(types("go on")).toBe(idNote());
  });

  for (const [name, more] of [
    ["claude -p", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ["the Agent SDK", { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }],
    ["an unattended run", { ...TERMINAL, AIDLC_UNATTENDED: "1" }],
  ] as Array<[string, Record<string, string>]>) {
    test(`${name}: no hook shows a line, so none is marked and the step carries it as before`, () => {
      work();
      expect(addPendingPersonLines(proj, SESSION, [LANDED], { forReply: true })).toBe(true);
      expect(shellHook(proj, more)).toBe("");
      expect(stopHook(proj, more)).not.toContain(LANDED);
      expect(notices(next(proj, terminal(SESSION, more)))).toContain(LANDED);
      expect(said()).toEqual([]);
      expect(types("go on", terminal(SESSION, more))).not.toContain(TOLD);
    });
  }
});
