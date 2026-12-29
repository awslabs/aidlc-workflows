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
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { cleanupTeamBuild, ENV, hook, next, ORCH, refundsTakenInClone, run } from "../harness/team-build.ts";
import {
  besideOf,
  changeTurnedDown,
  COMPARE,
  COMPARE_FIRST,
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
  stepAfter,
  TURNED_DOWN_LINE,
  withOwnChange,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const CHAT = "alice-chat";
const NEW_LINE = "FR3 monthly reports.";
// Her text and the lead's new line, put together.
const BOTH = OWN_RULES.replace("FR3 reports.", "FR3 monthly reports.");
const read = (path: string) => readFileSync(path, "utf-8");
const said = (step: Record<string, unknown>) => notices(step).join(" ");
const besideShown = (row: KeptText) => relative(row.alice, besideOf(row.copy)).replaceAll("\\", "/");
const goesOnLine = (row: KeptText) => `I'm building refunds from your copy as it is. The new text is next to it, at ${besideShown(row)}.`;

function asked(row = withOwnChange(refundsTakenInClone())): { row: KeptText; step: Record<string, unknown> } {
  leadChangesInput(row, MONTHLY);
  const step = stepAfter(row.alice, CHAT);
  expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBe(COMPARE);
  return { row, step };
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
