// covers: function:buildClaimNotes, audit:QUESTION_ASKED, audit:QUESTION_SHOWN
//
// The lead changes a shared input of which a builder's copy has a change of their own: the builder is asked, before the
// build goes on, whether to compare the two, once for each new version. When it is asked, in which words, what counts
// as having been asked, and where nothing is asked. What counts as a reply and what follows it is in
// t-unit-lead-change-reply.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  ENV,
  fetchRecords,
  finishBuild,
  HOME_RECORD,
  next,
  ORCH,
  planFrom,
  refundsTaken,
  refundsTakenInClone,
  run,
  STATE,
  takeIn,
  UNIT,
} from "../harness/team-build.ts";
import {
  besideOf,
  changeTurnedDown,
  COMPARE,
  COMPARE_FIRST,
  compareCounted,
  compareQuestion,
  type ChoiceShown,
  expectAsked,
  fileOf,
  GO_ON,
  homeCopyOf,
  hooksRun,
  keepsText,
  type KeptText,
  leadChangesInput,
  leadsOwnChange,
  leadSays,
  marksOf,
  MONTHLY,
  namedChat,
  notices,
  OWN_RULES,
  REQUIREMENTS,
  rowsOf,
  says,
  sendsChange,
  stepAfter,
  THREE_RULES,
  withOwnChange,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const CHAT = "alice-chat";
const UNIT_OF_WORK = "inception/units-generation/unit-of-work.md";
const TODAYS_LINE = "changed the requirements in the plan, and your copy has your own edits, so I kept yours as you left it and put the new version beside it, at ";
const NEW_LINE = "FR3 monthly reports.";
const read = (path: string) => readFileSync(path, "utf-8");
const said = (step: Record<string, unknown>) => notices(step).join(" ");

describe("the builder is asked to compare", () => {
  test("before the build goes on: the new line, two choices, her copy as it was and the lead's text next to it", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const step = stepAfter(row.alice, CHAT);
    expectAsked(step, compareQuestion([NEW_LINE]));
    expect(step.choices).toEqual([
      { label: COMPARE_FIRST, detail: "I show you where the two differ and what that means for refunds, and you say what your copy should have." },
      { label: GO_ON, detail: "refunds is built without that line, and the lead is told once you push." },
    ]);
    expect(read(row.copy)).toBe(OWN_RULES);
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    // On the record as every question of the engine's: its name, the chat it was shown in.
    expect(rowsOf(row.alice, "QUESTION_ASKED", COMPARE).length).toBe(1);
    expect(marksOf(row.record).length).toBe(1);
  });

  test("the agent is handed what to do on the first choice as this question's own note, and the person is not", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const step = stepAfter(row.alice, CHAT);
    const sentence = "When they pick Compare them first: read requirements.md and requirements.from-lead.md, tell them in plain words where " +
      "the two differ and what each difference means for refunds, ask what their copy should have, and end your turn. When they have said it, " +
      "change their copy as they say, then run `";
    expect(String(step.question_note)).toStartWith("This question is for the person, not for you: ");
    expect(String(step.question_note)).toContain(sentence);
    expect(String(step.question_note)).toMatch(/ next`\.$/);
    expect(`${step.question}${JSON.stringify(step.choices)}${step.numbered_prose_question}${said(step)}`).not.toContain("When they pick");
  });

  // Each way a newer version reaches a copy with a change of the builder's own.
  const ways: Array<[name: string, build: () => KeptText]> = [
    ["the text the lead turned down, put back on purpose", () => {
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()), OWN_RULES);
      keepsText(row, OWN_RULES);
      leadChangesInput(row, MONTHLY);
      return row;
    }],
    ["the same, in a workspace with no remote", () => {
      const row = changeTurnedDown(withThreeRules(refundsTaken()), OWN_RULES);
      keepsText(row, OWN_RULES);
      leadChangesInput(row, MONTHLY);
      return row;
    }],
    ["another builder's change, approved by the lead", () => {
      const row = withOwnChange(refundsTakenInClone());
      const bob = cloneOf(row.home.remote, "bob");
      expect(takeIn("web", ["checkout-ui", ...planFrom(row.home)], bob).status).toBe(0);
      fetchRecords(bob);
      next(bob);
      const intents = join(bob, "aidlc", "spaces", "web", "intents");
      const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
      writeFileSync(join(record, ...REQUIREMENTS.split("/")), MONTHLY);
      expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "monthly reports"], bob).status).toBe(0);
      fetchRecords(row.home.dir);
      next(row.home.dir);
      const approved = run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, monthly"], row.home.dir);
      expect(approved.status, approved.out).toBe(0);
      fetchRecords(row.alice);
      return row;
    }],
    ["Requirements Analysis done again at the lead's and approved", () => {
      const row = withOwnChange(refundsTakenInClone());
      writeFileSync(homeCopyOf(row.home), MONTHLY);
      // The lead's step sends what was approved in a later second than the last text refunds was sent. A person's
      // approval always is; this case can come to it within that second, so it waits until the second is over.
      const second = () => new Date().toISOString().slice(0, 19);
      const now = second();
      while (second() === now) Bun.sleepSync(20);
      appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, row.home.dir);
      expect(said(stepAfter(row.home.dir, "lead-chat"))).toContain("on the plan now, for refunds");
      fetchRecords(row.alice);
      return row;
    }],
  ];
  for (const [name, build] of ways) {
    test(`${name}: the same question`, () => {
      const row = build();
      expectAsked(stepAfter(row.alice, CHAT), compareQuestion([NEW_LINE]));
      expect(read(row.copy)).toBe(OWN_RULES);
    });
  }

  test("two new lines: both are shown, and the words follow", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, `${MONTHLY}\nFR4 alerts.\n`);
    const step = stepAfter(row.alice, CHAT);
    expectAsked(step, compareQuestion([NEW_LINE, "FR4 alerts."]));
    expect((step.choices as ChoiceShown[])[1].detail).toBe("refunds is built without them, and the lead is told once you push.");
  });

  // One build, each text the lead's newest in turn: until a reply the question is about the newest.
  test("a change with no line to show: how many lines changed and how many of them were taken out", () => {
    const row = withOwnChange(refundsTakenInClone());
    for (const [text, told] of [
      [`${THREE_RULES}\nFR4 alerts.\n\nFR5 exports.\n\nFR6 audits.\n`, " lead changed 3 lines."],
      ["# Requirements\n\nFR1 to FR3 in one.\n", " lead changed 3 lines, 2 of them taken out."],
      [THREE_RULES.replace("FR2 receipts.\n\n", ""), " lead took 1 line out."],
      ["# Requirements\n\nFR1 refunds.\n", " lead took 2 lines out."],
      // One reworded and the one after it taken out: counted, though the new one could be shown.
      ["# Requirements\n\nFR1 refunds in full only.\n\nFR3 reports.\n", " lead changed 2 lines, 1 of them taken out."],
      // A line moved to another place is one line changed and none taken out, alone and beside one that is.
      ["# Requirements\n\nFR2 receipts.\n\nFR3 reports.\n\nFR1 refunds.\n", " lead changed 1 line."],
      ["# Requirements\n\nFR3 reports.\n\nFR1 refunds.\n", " lead changed 2 lines, 1 of them taken out."],
    ]) {
      leadChangesInput(row, text);
      const step = stepAfter(row.alice, CHAT);
      expectAsked(step, compareCounted(told));
      expect((step.choices as ChoiceShown[])[1].detail).toBe("refunds is built without that change, and the lead is told once you push.");
    }
  });

  test("a line moved beside one that is new: the new one is shown, and nothing is said to be taken out", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, "# Requirements\n\nFR2 receipts.\n\nFR3 monthly reports.\n\nFR1 refunds.\n");
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion([NEW_LINE]));
  });

  // A limit of telling the lines by the run both texts keep: here that is the line that moved, so the two forms of the
  // reworded one fall on two sides of it. One line too many is counted, as taken out; that sends her to compare.
  test("a line moved up past one that is reworded: three lines changed, and one of them is said to be taken out though none was", () => {
    const row = withOwnChange(refundsTakenInClone(), THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail."));
    leadChangesInput(row, "# Requirements\n\nFR3 reports.\n\nFR1 refunds in full only.\n\nFR2 receipts.\n");
    expectAsked(stepAfter(row.alice, CHAT), compareCounted(" lead changed 3 lines, 1 of them taken out."));
  });

  // A limit of telling a moved line by its text alone: of two equal lines one was moved here and one taken out.
  test("of two equal lines one moved and one taken out: two lines changed, and the one taken out is not said", () => {
    const taken = refundsTakenInClone();
    const base = "# Requirements\n\nFR1 refunds.\nPriority: Must\n\nFR2 receipts.\nPriority: Must\n\nFR3 reports.\n";
    leadChangesInput(taken, base);
    next(taken.alice);
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), base.replace("FR1 refunds.", "FR1 refunds, partial amounts too."));
    expect(next(taken.alice).ask_type).toBe("unit-propose");
    leadChangesInput(taken, "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n\nFR3 reports.\nPriority: Must\n");
    expectAsked(stepAfter(taken.alice, CHAT), compareCounted(" lead changed 2 lines."));
  });

  test("a line she took over from the change before is not shown as new again", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    stepAfter(row.alice, CHAT);
    says(row.alice, CHAT, "1");
    writeFileSync(row.copy, OWN_RULES.replace("FR3 reports.", NEW_LINE));
    expect(next(row.alice, namedChat(CHAT)).ask_type).toBe("unit-propose");
    leadChangesInput(row, `${MONTHLY}\nFR4 alerts.\n`);
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion(["FR4 alerts."]));
  });

  test("the text her copy was made on is not to be found: neither a line nor a count", () => {
    const row = withOwnChange(refundsTakenInClone());
    const noted = join(row.record, ".aidlc-engine", "inputs-taken.json");
    const inputs = JSON.parse(read(noted)) as { taken: Record<string, string> };
    writeFileSync(noted, JSON.stringify({ ...inputs, taken: { ...inputs.taken, [REQUIREMENTS]: `sha256:${"0".repeat(64)}` } }));
    leadChangesInput(row, MONTHLY);
    expectAsked(stepAfter(row.alice, CHAT), compareCounted(""));
  });

  test("the new line is quoted as the lead wrote it, without the mark that begins it, and with no quote or code mark that could end it", () => {
    const row = withOwnChange(refundsTakenInClone());
    for (const [line, shown] of [
      ["4. FR4.4 With no tasks, `tally export` prints \"nothing\".", "FR4.4 With no tasks, 'tally export' prints 'nothing'."],
      ["- **FR4.4** With no tasks.", "**FR4.4** With no tasks."],
      ["## Export", "Export"],
      ["> A note.", "A note."],
      ["-5 degrees is allowed.", "-5 degrees is allowed."],
    ]) {
      leadChangesInput(row, `${THREE_RULES}\n${line}\n`);
      expectAsked(stepAfter(row.alice, CHAT), compareQuestion([shown]));
    }
  });

  test("the line the lead changed is the one she changed too: the same words", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, THREE_RULES.replace("FR1 refunds.", "FR1 refunds in full only."));
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion(["FR1 refunds in full only."]));
  });

  test("a copy with CRLF line ends: the same question as with LF", () => {
    const row = withOwnChange(refundsTakenInClone(), OWN_RULES.replace(/\n/g, "\r\n"));
    leadChangesInput(row, MONTHLY);
    const step = stepAfter(row.alice, CHAT);
    expectAsked(step, compareQuestion([NEW_LINE]));
    expect(JSON.stringify([step.question, step.choices])).not.toContain("\\r");
    expect(read(row.copy)).toBe(OWN_RULES.replace(/\n/g, "\r\n"));
  });

  // Two shared files of which she has a change of her own, changed by the lead between two of her steps.
  function twoChanged(): KeptText {
    const row = withOwnChange(refundsTakenInClone());
    const units = join(row.record, ...UNIT_OF_WORK.split("/"));
    writeFileSync(units, "# Units of work\n\nrefunds (partial too), checkout-ui, reporting.\n");
    expect(next(row.alice).ask_type).toBe("unit-propose");
    leadChangesInput(row, MONTHLY);
    const words = "the units say who reports";
    leadSays(row.home.dir, words);
    const sent = leadsOwnChange(row.home.dir, "unit-of-work.md", words, fileOf(row.home, "# Units of work\n\nrefunds, checkout-ui, reporting.\n\nReporting is weekly.\n", "new-units.md"));
    expect(sent.status, sent.out).toBe(0);
    fetchRecords(row.alice);
    return row;
  }
  const askedAbout = (step: Record<string, unknown>) => /changed the ([a-z ]+)\./.exec(String(step.question))?.[1] ?? "";
  const linesOfToday = (step: Record<string, unknown>) => notices(step).filter((line) => line.includes("put the new version beside it"));

  test("two shared files changed at once: one question each, one after the other, and with the first today's line of the other", () => {
    const row = twoChanged();
    const asked = [stepAfter(row.alice, CHAT), stepAfter(row.alice, CHAT, "2"), stepAfter(row.alice, CHAT, "2")];
    expect(asked.map((step) => step.ask_type)).toEqual([COMPARE, COMPARE, undefined]);
    const about = asked.slice(0, 2).map(askedAbout);
    expect([...about].sort()).toEqual(["requirements", "unit of work"]);
    expect(asked.map((step) => linesOfToday(step).length)).toEqual([1, 0, 0]);
    expect(linesOfToday(asked[0])[0]).toContain(`changed the ${about[1]} in the plan`);
  });

  test("two at once, and a stage run on its own right after the first reply: nothing is built with nothing said of the second", () => {
    const row = twoChanged();
    const first = stepAfter(row.alice, CHAT);
    says(row.alice, CHAT, "2");
    says(row.alice, CHAT, "/aidlc-code-generation");
    const alone = next(row.alice, namedChat(CHAT), ["--stage", "code-generation", "--single"]);
    expect([alone.kind, alone.ask_type], JSON.stringify(alone).slice(0, 600)).toEqual(["run-stage", undefined]);
    const second = askedAbout(first) === "requirements" ? "unit of work" : "requirements";
    expect([...linesOfToday(first), ...linesOfToday(alone)].join(" ")).toContain(`changed the ${second} in the plan`);
    expect(askedAbout(stepAfter(row.alice, CHAT))).toBe(second);
  });
});

describe("asked once for each new version", () => {
  test("the step taken again with no reply is the same question, and nothing of the build is handed out", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const first = stepAfter(row.alice, CHAT);
    hooksRun(row);
    const again = next(row.alice, namedChat(CHAT));
    expectAsked(again, String(first.question));
    expect(again.question_id).toBe(first.question_id);
    // The person's bare /aidlc is a command and no reply.
    expectAsked(stepAfter(row.alice, CHAT), String(first.question));
    expect(rowsOf(row.alice, "QUESTION_ASKED", COMPARE).length).toBe(1);
  });

  test("the work's state is written again before her reply: the reply counts all the same", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    stepAfter(row.alice, CHAT);
    const state = join(row.record, "aidlc-state.md");
    writeFileSync(state, `${read(state)}\n<!-- written again -->\n`);
    expect(stepAfter(row.alice, CHAT, "2").ask_type).toBeUndefined();
  });

  // What she asks for by a flag never waits for her reply, and the question is not lost by it. The engine moves the work
  // itself and goes on to the step there; a setting is a command it hands to the agent, with the next step after it.
  test("a jump typed at the question is carried out at once, and the question comes again before the stage it went to begins", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const first = stepAfter(row.alice, CHAT);
    says(row.alice, CHAT, "/aidlc --stage code-generation");
    const jump = next(row.alice, namedChat(CHAT), ["--stage", "code-generation"]);
    expect(said(jump)).toContain("Moved to Code Generation");
    expect(read(join(row.record, "aidlc-state.md"))).toContain("- **Current Stage**: code-generation");
    expectAsked(jump, String(first.question));
    const on = stepAfter(row.alice, CHAT, "2");
    expect([on.kind, on.stage], JSON.stringify(on).slice(0, 600)).toEqual(["run-stage", "code-generation"]);
  });

  test("a setting typed at the question is handed on at once, and the question comes again at the next plain step", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const first = stepAfter(row.alice, CHAT);
    says(row.alice, CHAT, "/aidlc --guard-policy off");
    const setting = next(row.alice, namedChat(CHAT), ["--guard-policy", "off"]);
    expect([setting.kind, setting.ask_type], JSON.stringify(setting).slice(0, 600)).toEqual(["print", undefined]);
    expect(String(setting.message)).toContain("guard-policy off");
    expectAsked(next(row.alice, namedChat(CHAT)), String(first.question));
  });

  test("paused work picked up again with a resume: the pause is lifted first, and the question comes at the step after it", () => {
    const row = withOwnChange(refundsTakenInClone());
    says(row.alice, CHAT, "let us stop here for today");
    expect(run(ORCH, ["park"], row.alice, namedChat(CHAT)).status).toBe(0);
    leadChangesInput(row, MONTHLY);
    const paused = next(row.alice, namedChat(CHAT));
    expect(paused.kind).toBe("parked");
    expect(said(paused)).toContain(TODAYS_LINE);
    const later = namedChat("alice-later");
    says(row.alice, "alice-later", "/aidlc --resume");
    const lift = next(row.alice, later, ["--resume"]);
    expect([lift.kind, lift.ask_type], JSON.stringify(lift).slice(0, 600)).toEqual(["print", undefined]);
    expect(String(lift.message)).toContain("unpark");
    expect(run(STATE, ["unpark"], row.alice, later).status).toBe(0);
    expectAsked(next(row.alice, later, ["--resume"]), compareQuestion([NEW_LINE]));
  });

  // Nothing is built on her copy with nothing said: the first step after the lead's change is one that puts no question.
  for (const [what, typed, flags, kind] of [
    ["a stage run on its own", "/aidlc-code-generation", ["--stage", "code-generation", "--single"], "run-stage"],
    ["a setting", "/aidlc --guard-policy off", ["--guard-policy", "off"], "print"],
  ] as const) {
    test(`${what}: today's line and no question; the next plain step puts it`, () => {
      const row = withOwnChange(refundsTakenInClone());
      leadChangesInput(row, MONTHLY);
      says(row.alice, CHAT, typed);
      const step = next(row.alice, namedChat(CHAT), [...flags]);
      expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 600)).toEqual([kind, undefined]);
      expect(said(step)).toContain(TODAYS_LINE);
      expect(marksOf(row.record)).toEqual([]);
      expectAsked(stepAfter(row.alice, CHAT), compareQuestion([NEW_LINE]));
    });
  }

  test("her words belong to the work in hand, and the lead's change comes before that answer: the stage is handed out with today's line", () => {
    const row = withOwnChange(refundsTakenInClone());
    says(row.alice, CHAT, "/aidlc add a csv export of all refunds");
    const read = next(row.alice, namedChat(CHAT), ["add a csv export of all refunds"]);
    const request = /`[^`]* next (--request [0-9a-f]{8})`/.exec(String(read.message))?.[1];
    expect(request, JSON.stringify(read).slice(0, 900)).toBeDefined();
    const routing = next(row.alice, namedChat(CHAT), request!.split(" "));
    expect(routing.ask_type, JSON.stringify(routing).slice(0, 900)).toBe("new-work-routing");
    leadChangesInput(row, MONTHLY);
    says(row.alice, CHAT, "1");
    const on = next(row.alice, namedChat(CHAT), String(routing.continue_command).replace(/^.* next /, "").split(" "));
    expect([on.kind, on.ask_type], JSON.stringify(on).slice(0, 900)).toEqual(["run-stage", undefined]);
    expect(said(on)).toContain(TODAYS_LINE);
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion([NEW_LINE]));
  });

  for (const [where, stage] of [["another stage", "code-generation"], ["the stage the work is at", "functional-design"]] as const) {
    test(`a jump to ${where} as the first step after the lead's change: the question in the same answer, and today's line not beside it`, () => {
      const row = withOwnChange(refundsTakenInClone());
      leadChangesInput(row, MONTHLY);
      says(row.alice, CHAT, `/aidlc --stage ${stage}`);
      expectAsked(next(row.alice, namedChat(CHAT), ["--stage", stage]), compareQuestion([NEW_LINE]));
      expect(read(join(row.record, "aidlc-state.md"))).toContain(`- **Current Stage**: ${stage}`);
    });
  }

  test("the lead changes it again before a reply: one question, about the newest text; after a reply, a new one", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, THREE_RULES.replace("FR3 reports.", "FR3 weekly reports."));
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion(["FR3 weekly reports."]));
    leadChangesInput(row, MONTHLY);
    expectAsked(stepAfter(row.alice, "alice-later"), compareQuestion([NEW_LINE]));
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    expect(stepAfter(row.alice, "alice-later", "2").ask_type).toBeUndefined();
    leadChangesInput(row, MONTHLY.replace("FR2 receipts.", "FR2 receipts by mail."));
    expect(stepAfter(row.alice, "alice-last").ask_type).toBe(COMPARE);
  });

  test("the file next to the copy is taken away: written again while the question waits, left as she left it after a reply", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    stepAfter(row.alice, CHAT);
    rmSync(besideOf(row.copy));
    expect(stepAfter(row.alice, "alice-later").ask_type).toBe(COMPARE);
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    stepAfter(row.alice, "alice-later", "2");
    rmSync(besideOf(row.copy));
    const after = stepAfter(row.alice, "alice-last");
    expect(after.ask_type).toBeUndefined();
    expect(said(after)).not.toContain("changed the requirements");
    expect(existsSync(besideOf(row.copy))).toBe(false);
  });

  test("told of it by the release before, and not asked: asked once after the update", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    stepAfter(row.alice, CHAT);
    // What the release before leaves: the file next to the copy and the note that hers was kept, and no mark of a question.
    for (const mark of marksOf(row.record)) rmSync(join(row.record, ".aidlc-engine", mark));
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    expect(stepAfter(row.alice, "alice-updated").ask_type).toBe(COMPARE);
    expect(stepAfter(row.alice, "alice-updated", "2").ask_type).toBeUndefined();
  });
});

describe("where nothing is asked", () => {
  test("the lead's change is in her copy already: no question and no line", () => {
    const row = withOwnChange(refundsTakenInClone(), OWN_RULES.replace("FR3 reports.", NEW_LINE));
    leadChangesInput(row, MONTHLY);
    const step = stepAfter(row.alice, CHAT);
    expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 400)).toEqual(["run-stage", undefined]);
    expect(said(step)).not.toContain("changed the requirements");
  });

  // Her step after the lead's `change` of a text she made her `own` of, both from `base`.
  function stepOver(base: string, own: string, change: string): Record<string, unknown> {
    const taken = refundsTakenInClone();
    leadChangesInput(taken, base);
    next(taken.alice);
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), own);
    expect(next(taken.alice).ask_type).toBe("unit-propose");
    leadChangesInput(taken, change);
    return stepAfter(taken.alice, CHAT);
  }

  // A limit: the check counts a change's lines and does not say where one stands.
  test("the lead's new line stands elsewhere in her copy, and not where the lead put it: it counts as in, and she is not asked", () => {
    const rated = (first: string, second: string) => `# Requirements\n\nFR1 refunds.\nPriority: ${first}\n\nFR2 receipts.\nPriority: ${second}\n`;
    const step = stepOver(rated("Should", "Should"), rated("Should", "Must"), rated("Must", "Should"));
    expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 400)).toEqual(["run-stage", undefined]);
    expect(said(step)).not.toContain("changed the requirements");
  });

  test("the lead moved a line, and nothing else: that is not in her copy, and she is asked", () => {
    const base = "# Requirements\n\n## In\n\nReports.\n\n## Out\n\nMail.\n";
    expectAsked(stepOver(base, base.replace("Mail.", "Mail, not even receipts."), "# Requirements\n\n## In\n\n## Out\n\nMail.\n\nReports.\n"),
      compareCounted(" lead changed 1 line."));
  });

  test("the lead takes out a line she has written anew: that is not in her copy, and she is asked", () => {
    const row = withOwnChange(refundsTakenInClone(), THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail."));
    leadChangesInput(row, THREE_RULES.replace("FR2 receipts.\n\n", ""));
    expectAsked(stepAfter(row.alice, CHAT), compareCounted(" lead took 1 line out."));
  });

  test("work that is no Unit's build, as the lead's own: not asked, whatever its folder holds of kept texts", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    expect(stepAfter(row.alice, CHAT).ask_type).toBe(COMPARE);
    const lead = join(row.home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    mkdirSync(join(lead, ".aidlc-engine"), { recursive: true });
    cpSync(join(row.record, ".aidlc-engine", "inputs-taken.json"), join(lead, ".aidlc-engine", "inputs-taken.json"));
    writeFileSync(homeCopyOf(row.home), OWN_RULES);
    const step = stepAfter(row.home.dir, "lead-chat");
    expect(step.ask_type, JSON.stringify(step).slice(0, 600)).not.toBe(COMPARE);
    expect(said(step)).not.toContain("put the new version beside it");
    expect(rowsOf(row.home.dir, "QUESTION_ASKED", COMPARE)).toEqual([]);
  });

  test("her own change waits for the lead: nothing is said of the lead's", () => {
    const row = withOwnChange(refundsTakenInClone());
    sendsChange(row);
    leadChangesInput(row, MONTHLY);
    const step = stepAfter(row.alice, CHAT);
    expect(step.ask_type).toBeUndefined();
    expect(said(step)).not.toContain("changed the requirements");
  });

  test("she sends her own change while the question waits: it is not put again while the lead has hers to answer", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    expect(stepAfter(row.alice, CHAT).ask_type).toBe(COMPARE);
    sendsChange(row);
    fetchRecords(row.alice);
    const step = stepAfter(row.alice, CHAT);
    expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBeUndefined();
    expect(said(step)).not.toContain("I'm building refunds from your copy");
  });

  test("her copy has no change of her own: it takes the lead's text, with the line it has", () => {
    const taken = withThreeRules(refundsTakenInClone());
    leadChangesInput(taken, MONTHLY);
    const step = stepAfter(taken.alice, CHAT);
    expect(step.ask_type).toBeUndefined();
    expect(notices(step)).toContain("lead changed the requirements in the plan; refunds uses the new version from here.");
    expect(read(join(taken.record, ...REQUIREMENTS.split("/")))).toBe(MONTHLY);
  });

  test("a run with nobody there: today's line in its output, the build goes on, and her next chat is asked", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const alone = next(row.alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "nobody", AIDLC_UNATTENDED: "1" });
    expect([alone.kind, alone.ask_type]).toEqual(["run-stage", undefined]);
    expect(said(alone)).toContain(TODAYS_LINE);
    expect(marksOf(row.record)).toEqual([]);
    expectAsked(stepAfter(row.alice, CHAT), compareQuestion([NEW_LINE]));
  });

  test("the Stop hook's own look writes nothing, and once the question is put it gets that question too", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const look = () => {
      const looked = run(ORCH, ["next"], row.alice, { ...namedChat(CHAT), AIDLC_STOP_HOOK_PROBE: "1" });
      expect(looked.status, looked.out).toBe(0);
      return looked.out;
    };
    expect(look()).not.toContain(COMPARE);
    expect(marksOf(row.record)).toEqual([]);
    expect(existsSync(besideOf(row.copy))).toBe(false);
    stepAfter(row.alice, CHAT);
    const written = [rowsOf(row.alice, "QUESTION_ASKED", COMPARE).length, rowsOf(row.alice, "QUESTION_SHOWN", COMPARE).length];
    // The step beneath would send the agent on past the question it was just handed.
    expect(look()).toContain(COMPARE);
    expect([rowsOf(row.alice, "QUESTION_ASKED", COMPARE).length, rowsOf(row.alice, "QUESTION_SHOWN", COMPARE).length]).toEqual(written);
    // A newer version nobody was asked about yet: the look does not put that question.
    stepAfter(row.alice, CHAT, "2");
    leadChangesInput(row, `${MONTHLY}\nFR4 alerts.\n`);
    expect(look()).not.toContain(COMPARE);
    expect(marksOf(row.record).filter((name) => !name.endsWith("-said.json")).length).toBe(1);
  });

  test("pushed: today's line once and no question; turned down and taken back, she is asked when she builds again", () => {
    const row = withOwnChange(refundsTakenInClone());
    says(row.alice, CHAT, "build refunds");
    codeGenerated(row.alice, row.record);
    finishBuild(row.record);
    appendAuditEntry("GATE_APPROVED", { Stage: "code-generation" }, row.alice, basename(row.record), "payments");
    expect(run(UNIT, ["push"], row.alice).status).toBe(0);
    fetchRecords(row.home.dir);
    stepAfter(row.alice, CHAT);
    leadChangesInput(row, MONTHLY);
    const pushed = stepAfter(row.alice, CHAT);
    expect(pushed.ask_type).not.toBe(COMPARE);
    expect(said(pushed)).toContain(TODAYS_LINE);
    expect(marksOf(row.record)).toEqual([]);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "billing needs the ledger entry too"], row.home.dir).status).toBe(0);
    expect(stepAfter(row.alice, CHAT).ask_type).toBe("unit-turned-down");
    says(row.alice, CHAT, "yes, take it back");
    const chat = namedChat(CHAT);
    const back = run(ORCH, ["report", "--result", "resumed", "--choice", "redo", "--target", "code-generation"], row.alice, chat);
    const jump = /`(bun (?:--config=\S+ --no-env-file )?\S+aidlc-jump\.ts execute [^`]+)`/.exec(String(back.json?.message))?.[1];
    expect(jump, back.out).toBeDefined();
    cpSync(AIDLC_SRC, join(row.alice, ".claude"), { recursive: true });
    const ran = spawnSync("bash", ["-c", bashLine(jump!)], { cwd: row.alice, encoding: "utf-8", env: chat });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
    expectAsked(next(row.alice, chat), compareQuestion([NEW_LINE]));
  });
});
