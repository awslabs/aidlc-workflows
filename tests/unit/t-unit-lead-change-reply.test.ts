// covers: function:buildClaimNotes, subcommand:aidlc-unit:push, audit:QUESTION_REPLIED
//
// What follows the builder's reply to the question whether to compare the lead's change of a shared input with their
// own copy: any reply settles it for that version, the build goes on from the copy as it then is, the builder reads
// once that it does, and the record never says they chose what they did not. Then which words count as the reply, and
// where none can be noted; then what the lead reads after the push. When the question is asked is in
// t-unit-lead-change-asked.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { cleanupTeamBuild, ENV, fetchRecords, hook, next, ORCH, refundsTakenInClone, run, UNIT } from "../harness/team-build.ts";
import {
  besideOf,
  changeTurnedDown,
  COMPARE,
  COMPARE_FIRST,
  compareOlder,
  compareQuestion,
  type ChoiceShown,
  expectAsked,
  GO_ON,
  hooksRun,
  keepsText,
  type KeptText,
  leadChangesInput,
  leadReads,
  leftItsTime,
  MADE_BEFORE_LINE,
  MONTHLY,
  namedChat,
  notices,
  OWN_RULES,
  pastThisSecond,
  picks,
  pushesUnit,
  REQUIREMENTS,
  rowsOf,
  says,
  sendsChange,
  stepAfter,
  THREE_RULES,
  TURNED_DOWN_LINE,
  withOwnChange,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const CHAT = "alice-chat";
const NEW_LINE = "FR3 monthly reports.";
// The lead's next change, on top of that one.
const BY_MAIL = MONTHLY.replace("FR2 receipts.", "FR2 receipts by mail.");
const USES_NEW = "lead changed the requirements in the plan; refunds uses the new version from here.";
// Her text and the lead's new line, put together.
const BOTH = OWN_RULES.replace("FR3 reports.", "FR3 monthly reports.");
const read = (path: string) => readFileSync(path, "utf-8");
const said = (step: Record<string, unknown>) => notices(step).join(" ");
const besideShown = (row: KeptText) => relative(row.alice, besideOf(row.copy)).replaceAll("\\", "/");
const goesOnLine = (row: KeptText) => `I'm building refunds from your copy as it is. The new text is next to it, at ${besideShown(row)}.`;

function asked(row = withOwnChange(refundsTakenInClone()), text = MONTHLY): { row: KeptText; step: Record<string, unknown> } {
  leadChangesInput(row, text);
  const step = stepAfter(row.alice, CHAT);
  expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBe(COMPARE);
  return { row, step };
}

// She picks to compare and says what her copy should have, and the agent writes it.
function compares({ row, step }: ReturnType<typeof asked>, words: string, text: string): KeptText {
  picks(row.alice, CHAT, String(step.question), step.choices as ChoiceShown[], COMPARE_FIRST);
  says(row.alice, CHAT, words);
  writeFileSync(row.copy, text);
  return row;
}

// Her own change taken out, the older text kept for the part the lead changed: her copy is then the text the build took
// last, letter for letter. `after` is the agent's next step.
const PUT_BACK = "take my change out again, and leave the reports as they were";
function putBack(from = asked(), text = THREE_RULES): { row: KeptText; after: Record<string, unknown> } {
  const row = compares(from, PUT_BACK, text);
  return { row, after: next(row.alice, namedChat(CHAT)) };
}

// A run nobody attends.
const NOBODY = { ...ENV, AIDLC_SESSION_OVERRIDE: "nobody", AIDLC_UNATTENDED: "1" };

// A change of hers the lead turned down, which she builds with all the same.
function keptAfterTheNo(): KeptText {
  const down = changeTurnedDown(withThreeRules(refundsTakenInClone()), OWN_RULES);
  keepsText(down, OWN_RULES);
  return down;
}

// The build's own stage, with none of its questions before it.
function expectBuildGoesOn(step: Record<string, unknown>): void {
  expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 600)).toEqual(["run-stage", undefined]);
}

// The build goes on from her copy as it is, and she reads that it does and where the new text is.
function expectGoesOn(step: Record<string, unknown>): void {
  expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 600)).toEqual(["run-stage", undefined]);
  expect(said(step)).toContain("I'm building refunds from your copy as it is. The new text is next to it, at ");
}

// The end of the agent's turn in her chat: Claude Code's Stop hook, which lets it end while the question waits.
function turnEnds({ alice, record }: KeptText): void {
  const ran = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "continue-workflow"], {
    cwd: alice, encoding: "utf-8", env: { ...namedChat(CHAT), CLAUDE_PROJECT_DIR: alice, AIDLC_PROJECT_DIR: alice },
    input: JSON.stringify({ cwd: alice, hook_event_name: "Stop", session_id: CHAT, stop_hook_active: false }),
  });
  expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
  expect(ran.stdout).not.toContain('"block"');
  expect(leftItsTime(record, "continue-workflow")).toBe(true);
}

describe("after the reply", () => {
  test("go on with her copy: the build goes on, she reads it once with where the new text is, and is not asked again", () => {
    const { row } = asked();
    const step = stepAfter(row.alice, CHAT, "2");
    expectBuildGoesOn(step);
    expect(notices(step)).toContain(goesOnLine(row));
    expect(read(row.copy)).toBe(OWN_RULES);
    for (const chat of [CHAT, "alice-later"]) {
      const after = stepAfter(row.alice, chat);
      expectBuildGoesOn(after);
      expect(said(after)).not.toContain("I'm building refunds from your copy");
      expect(said(after)).not.toContain("changed the requirements");
    }
  });

  test("the same by a pick in the question box", () => {
    const { row, step } = asked();
    picks(row.alice, CHAT, String(step.question), step.choices as ChoiceShown[], GO_ON);
    expect(readAuditShardEvents(row.alice).filter((event) => event.event === "QUESTION_REPLIED").map((event) => auditBlockField(event.block, "Reply"))).toEqual([GO_ON]);
    const after = next(row.alice, namedChat(CHAT));
    expectBuildGoesOn(after);
    expect(notices(after)).toContain(goesOnLine(row));
  });

  test("compared, and the lead's line put into her copy: nothing more is said of it, and her changed copy is asked about as any is", () => {
    const { row, step } = asked();
    picks(row.alice, CHAT, String(step.question), step.choices as ChoiceShown[], COMPARE_FIRST);
    says(row.alice, CHAT, "take the monthly one, keep the rest");
    writeFileSync(row.copy, BOTH);
    const after = next(row.alice, namedChat(CHAT));
    expect(after.ask_type).toBe("unit-propose");
    expect(said(after)).not.toContain("I'm building refunds from your copy");
    const later = stepAfter(row.alice, "alice-later");
    expectBuildGoesOn(later);
    expect(said(later)).not.toContain("I'm building refunds from your copy");
    expect(read(row.copy)).toBe(BOTH);
  });

  // With Construction going on by itself the hook would send the agent on, and the build would go on without her word.
  test("while the two are compared, the Stop hook's look still gets the question; after her word the build goes on", () => {
    const { row, step } = asked();
    const look = () => run(ORCH, ["next"], row.alice, { ...namedChat(CHAT), AIDLC_STOP_HOOK_PROBE: "1" }).out;
    picks(row.alice, CHAT, String(step.question), step.choices as ChoiceShown[], COMPARE_FIRST);
    expect(look()).toContain(COMPARE);
    expectBuildGoesOn(stepAfter(row.alice, CHAT, "leave my copy as it is"));
    expect(look()).not.toContain(COMPARE);
  });

  test("compared, and the chat ends before she says what her copy should have: the next chat goes on and says so once", () => {
    const { row } = asked();
    says(row.alice, CHAT, "1");
    const later = stepAfter(row.alice, "alice-later");
    expectBuildGoesOn(later);
    expect(notices(later)).toContain(goesOnLine(row));
    expect(said(stepAfter(row.alice, "alice-last"))).not.toContain("I'm building refunds from your copy");
  });

  test("she deletes the file next to her copy, then goes on: the build goes on, and no line names a file that is not there", () => {
    const { row } = asked();
    rmSync(besideOf(row.copy));
    const step = stepAfter(row.alice, CHAT, "2");
    expectBuildGoesOn(step);
    expect(said(step)).not.toContain("I'm building refunds from your copy");
    expect(existsSync(besideOf(row.copy))).toBe(false);
  });

  test("a reply that picks nothing: the build goes on from her copy, and nothing on the record says she chose to keep it", () => {
    const { row } = asked();
    const step = stepAfter(row.alice, CHAT, "first fix the test");
    expectBuildGoesOn(step);
    expect(notices(step)).toContain(goesOnLine(row));
    expect(rowsOf(row.alice, "QUESTION_ASKED", COMPARE).length).toBe(1);
    expect(rowsOf(row.alice, "QUESTION_ANSWERED", COMPARE)).toEqual([]);
    const reply = readAuditShardEvents(row.alice).findLast((event) => event.event === "HUMAN_TURN");
    expect(auditBlockField(reply?.block ?? "", "Open Question")).toBe(COMPARE);
  });
});

// A copy she never touched is that text too. What tells hers apart is that it was kept over the lead's newer one.
describe("compared, and her copy put back to the text it was made from", () => {
  test("it stays as she said, and she reads once that the build goes on from it", () => {
    const { row, after } = putBack();
    expectBuildGoesOn(after);
    expect(notices(after)).toContain(goesOnLine(row));
    expect(read(row.copy)).toBe(THREE_RULES);
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    for (const chat of [CHAT, "alice-later"]) {
      const later = stepAfter(row.alice, chat);
      expectBuildGoesOn(later);
      expect(said(later)).not.toContain("I'm building refunds from your copy");
      expect(said(later)).not.toContain("changed the requirements");
      expect(read(row.copy)).toBe(THREE_RULES);
    }
  });

  test("the first step after her words is a run nobody attends: her copy stays, and her next chat reads that the build goes on from it", () => {
    const row = compares(asked(), PUT_BACK, THREE_RULES);
    const alone = next(row.alice, NOBODY);
    expectBuildGoesOn(alone);
    expect(read(row.copy)).toBe(THREE_RULES);
    expect(said(alone)).not.toContain("changed the requirements");
    const later = stepAfter(row.alice, "alice-later");
    expectBuildGoesOn(later);
    expect(notices(later)).toContain(goesOnLine(row));
  });

  test("the lead changes it again: she is asked about that version, and reads that her copy is the earlier text she kept", () => {
    const { row } = putBack();
    leadChangesInput(row, BY_MAIL);
    expectAsked(stepAfter(row.alice, "alice-later"), compareOlder("FR2 receipts by mail.", NEW_LINE));
    expect(read(row.copy)).toBe(THREE_RULES);
    expect(read(besideOf(row.copy))).toBe(BY_MAIL);
  });

  test("the lead changes it again, and nobody is there: her copy stays, the output says so, and her next chat is asked", () => {
    const { row } = putBack();
    leadChangesInput(row, BY_MAIL);
    const alone = next(row.alice, NOBODY);
    expectBuildGoesOn(alone);
    expect(said(alone)).toContain("so I kept yours as you left it and put the new version beside it");
    expect(read(row.copy)).toBe(THREE_RULES);
    expectAsked(stepAfter(row.alice, "alice-later"), compareOlder("FR2 receipts by mail.", NEW_LINE));
  });

  test("she writes a change of her own into it again, and the lead changes it again: she reads that her copy has a change of her own", () => {
    const { row } = putBack();
    writeFileSync(row.copy, `${THREE_RULES}\nFR4 a rule of our own.\n`);
    expect(next(row.alice, namedChat(CHAT)).ask_type).toBe("unit-propose");
    leadChangesInput(row, BY_MAIL);
    expectAsked(stepAfter(row.alice, "alice-later"), compareQuestion(["FR2 receipts by mail.", NEW_LINE]));
  });

  test("then she takes the lead's: it is hers no more, and the lead's next change goes in by itself", () => {
    const { row } = putBack();
    says(row.alice, CHAT, "take the lead's after all");
    writeFileSync(row.copy, read(besideOf(row.copy)));
    expectBuildGoesOn(next(row.alice, namedChat(CHAT)));
    leadChangesInput(row, BY_MAIL);
    const later = stepAfter(row.alice, "alice-later");
    expectBuildGoesOn(later);
    expect(notices(later)).toContain(USES_NEW);
    expect(read(row.copy)).toBe(BY_MAIL);
  });

  test("the lead goes back to that text: nothing is kept over it any more, and the lead's next change goes in by itself", () => {
    const { row } = putBack();
    leadChangesInput(row, THREE_RULES);
    expectBuildGoesOn(stepAfter(row.alice, "alice-later"));
    expect(read(row.copy)).toBe(THREE_RULES);
    leadChangesInput(row, BY_MAIL);
    const later = stepAfter(row.alice, "alice-last");
    expectBuildGoesOn(later);
    expect(notices(later)).toContain(USES_NEW);
    expect(read(row.copy)).toBe(BY_MAIL);
  });

  // What is asked once is a version, and one asked about can come back after she has taken the lead's text.
  test("she took the lead's text instead, and the lead goes back to the version she was asked about: it goes in", () => {
    const row = compares(asked(), "take the lead's", MONTHLY);
    expectBuildGoesOn(next(row.alice, namedChat(CHAT)));
    for (const [chat, text] of [["alice-later", BY_MAIL], ["alice-last", MONTHLY]] as const) {
      leadChangesInput(row, text);
      const step = stepAfter(row.alice, chat);
      expectBuildGoesOn(step);
      expect(notices(step)).toContain(USES_NEW);
      expect(read(row.copy)).toBe(text);
    }
  });

  test("that text is her own change, approved as she sent it: it stays all the same", () => {
    const taken = withThreeRules(refundsTakenInClone());
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, OWN_RULES);
    sendsChange(taken);
    next(taken.home.dir);
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial amounts"], taken.home.dir);
    expect(approved.status, approved.out).toBe(0);
    fetchRecords(taken.alice);
    next(taken.alice);
    writeFileSync(copy, `${OWN_RULES}\nFR4 a rule of our own.\n`);
    expect(next(taken.alice).ask_type).toBe("unit-propose");
    const { row, after } = putBack(asked({ ...taken, copy }, BOTH), OWN_RULES);
    expectBuildGoesOn(after);
    expect(notices(after)).toContain(goesOnLine(row));
    expect(read(row.copy)).toBe(OWN_RULES);
  });

  test("after a turn-down: a later chat reads that her copy was changed and left alone, not that the approved text is used", () => {
    const { row } = putBack(asked(keptAfterTheNo()));
    const later = stepAfter(row.alice, "alice-later");
    expect(notices(later)).toContain('The lead turned down your change to the requirements: "full refunds only". ' +
      "You've changed your copy since you asked, so I left it alone and I'm carrying on with it: " +
      relative(row.alice, row.copy).replaceAll("\\", "/"));
    expect(said(later)).not.toContain("the approved one");
  });
});

describe("what counts as the reply, and where none can be noted", () => {
  test("the chat closed with no reply, the next one opened with a bare /aidlc: shown again there, and a reply there settles it", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    const first = stepAfter(row.alice, CHAT);
    turnEnds(row);
    const later = stepAfter(row.alice, "alice-later");
    expectAsked(later, compareQuestion([NEW_LINE]));
    expect(later.question_id).toBe(first.question_id);
    expect(rowsOf(row.alice, "QUESTION_SHOWN", COMPARE).length).toBe(1);
    expect(stepAfter(row.alice, "alice-later", "2").ask_type).toBeUndefined();
    expect(stepAfter(row.alice, "alice-last").ask_type).toBeUndefined();
  });

  // A limit, as at the lead's own questions: words in any chat on the same Unit count as the reply, shown it or not.
  for (const [what, openBefore] of [
    ["the chat closed with no reply, and the next one opened with words", false],
    ["words in another chat that was open on the same Unit before the question", true],
  ] as const) {
    test(`${what}: they count as the reply, and she reads there that the build goes on from her copy`, () => {
      const row = withOwnChange(refundsTakenInClone());
      if (openBefore) stepAfter(row.alice, "alice-other");
      leadChangesInput(row, MONTHLY);
      stepAfter(row.alice, CHAT);
      turnEnds(row);
      expectGoesOn(stepAfter(row.alice, "alice-other", "carry on with refunds"));
      expect(stepAfter(row.alice, CHAT).ask_type).toBeUndefined();
      expect(rowsOf(row.alice, "QUESTION_ANSWERED", COMPARE)).toEqual([]);
    });
  }

  // Where a reply could not have been noted, by what the hooks leave: the question is not put again. The next step goes
  // on from her copy and says so, and no later chat is asked.
  const inChat = namedChat(CHAT);
  const noHook = { ...ENV, AIDLC_SESSION_OVERRIDE: CHAT };
  const nothing = () => {};
  const opens = ({ alice }: KeptText) => says(alice, CHAT, "/aidlc");
  const unheard: Array<[what: string, chat: NodeJS.ProcessEnv, before: (row: KeptText) => void, after: (row: KeptText) => void]> = [
    ["no hook at all, and the check for a person switched off", noHook, nothing, nothing],
    ["every hook stopped once the question was put", inChat, opens, nothing],
    ["the agent's turn ended after it, and nothing she said is noted since", inChat, opens, turnEnds],
    ["none of this chat's messages was noted, and the other hooks run", inChat, hooksRun, hooksRun],
  ];
  for (const [what, chat, before, after] of unheard) {
    test(`${what}: asked once, then the build goes on and says so, and a later chat is not asked`, () => {
      const row = withOwnChange(refundsTakenInClone());
      leadChangesInput(row, MONTHLY);
      before(row);
      pastThisSecond();
      expectAsked(next(row.alice, chat), compareQuestion([NEW_LINE]));
      after(row);
      expectGoesOn(next(row.alice, chat));
      for (const later of [next(row.alice, chat), next(row.alice, namedChat("alice-later")), stepAfter(row.alice, "alice-last")]) {
        expect(later.ask_type).toBeUndefined();
        expect(said(later)).not.toContain("I'm building refunds from your copy");
        expect(said(later)).not.toContain("changed the requirements");
      }
      expect(rowsOf(row.alice, "QUESTION_ANSWERED", COMPARE)).toEqual([]);
    });
  }

  test("every hook stopped once the question was put a second time: the last asking counts, and the build goes on", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    opens(row);
    pastThisSecond();
    expectAsked(next(row.alice, inChat), compareQuestion([NEW_LINE]));
    hooksRun(row);
    pastThisSecond();
    expectAsked(next(row.alice, inChat), compareQuestion([NEW_LINE]));
    expectGoesOn(next(row.alice, inChat));
  });

  // A limit: the hook that notes replies fails in the middle of a chat, and the tool holds the question in a box of its
  // own, so that the pick comes back inside the turn. Nothing kept tells that from the agent taking the step again.
  const waysOut: Array<[way: string, chat: string, takes: (row: KeptText) => void]> = [
    ["the agent's turn ends, as it does when she picks to compare", CHAT, turnEnds],
    ["she opens a new chat", "alice-later", nothing],
  ];
  for (const [way, chat, takes] of waysOut) {
    test(`her picks in the tool's own box are not noted: the question comes back at each, until ${way}`, () => {
      const row = withOwnChange(refundsTakenInClone());
      leadChangesInput(row, MONTHLY);
      opens(row);
      pastThisSecond();
      for (let pick = 0; pick < 3; pick++) {
        expectAsked(next(row.alice, inChat), compareQuestion([NEW_LINE]));
        hooksRun(row);
      }
      takes(row);
      expectGoesOn(next(row.alice, namedChat(chat)));
    });
  }

  test("a turn the tool began by itself, after the one that put the question: her reply could still be noted, and the question stands", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    opens(row);
    pastThisSecond();
    expectAsked(next(row.alice, inChat), compareQuestion([NEW_LINE]));
    turnEnds(row);
    // Claude Code hands its hook the path of the chat's own record, which has no row of this turn yet.
    const began = hook(row.alice, inChat, {
      hook_event_name: "UserPromptSubmit", session_id: CHAT, transcript_path: join(row.alice, "chat.jsonl"),
      prompt: "<task-notification>\n<status>completed</status>\n</task-notification>",
    });
    expect(began.status, began.out).toBe(0);
    expect(readAuditShardEvents(row.alice).at(-1)?.event).toBe("HOST_TURN");
    expectAsked(next(row.alice, inChat), compareQuestion([NEW_LINE]));
    expectGoesOn(stepAfter(row.alice, CHAT, "2"));
  });
});

describe("what the lead reads after the push", () => {
  test("her copy kept as it was: that they kept it over the later change", () => {
    const { row } = asked();
    stepAfter(row.alice, CHAT, "2");
    pushesUnit(row);
    expect(leadReads(row)).toEqual([MADE_BEFORE_LINE]);
  });

  test("the same on a text the lead had turned down: both, the turn-down first", () => {
    const down = changeTurnedDown(withThreeRules(refundsTakenInClone()), OWN_RULES);
    keepsText(down, OWN_RULES);
    const { row } = asked(down);
    stepAfter(row.alice, CHAT, "2");
    pushesUnit(row);
    expect(leadReads(row)).toEqual([TURNED_DOWN_LINE, MADE_BEFORE_LINE]);
  });

  // The copy has no line of hers then, only an older one of the lead's: the second line stands as it is.
  for (const [where, build, reads] of [
    ["no turn-down: that they kept it", () => putBack(), [MADE_BEFORE_LINE]],
    ["after a turn-down: both, the turn-down first", () => putBack(asked(keptAfterTheNo())), [TURNED_DOWN_LINE, MADE_BEFORE_LINE]],
  ] as Array<[string, () => { row: KeptText }, string[]]>) {
    test(`her copy put back to the text it was made from, ${where}`, () => {
      const { row } = build();
      pushesUnit(row);
      expect(leadReads(row)).toEqual(reads);
    });
  }

  // A limit of the check whether the change is in her copy: it counts lines, and does not see where one stands. She is
  // not asked; the lead hears of her text all the same.
  test("the lead's new line stands under one requirement and hers under another: she is not asked, and the lead reads that she kept her text", () => {
    const taken = refundsTakenInClone();
    const [base, own, change] = [
      "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n",
      "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n\nFR9 a rule of our own.\nPriority: Must\n",
      "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\nPriority: Must\n",
    ];
    leadChangesInput(taken, base);
    next(taken.alice);
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, own);
    expect(next(taken.alice).ask_type).toBe("unit-propose");
    leadChangesInput(taken, change);
    const step = stepAfter(taken.alice, CHAT);
    expectBuildGoesOn(step);
    expect(said(step)).not.toContain("changed the requirements");
    expect(read(copy)).toBe(own);
    pushesUnit(taken);
    expect(leadReads(taken)).toEqual([MADE_BEFORE_LINE]);
  });

  // The line stands as it is with no turn-down: it is the lead's only word that an edit never sent is in the build.
  test("the lead's line put into her copy by hand: the line as it is today", () => {
    const { row } = asked();
    says(row.alice, CHAT, "1");
    writeFileSync(row.copy, BOTH);
    next(row.alice, namedChat(CHAT));
    pushesUnit(row);
    expect(leadReads(row)).toEqual([MADE_BEFORE_LINE]);
  });
});
