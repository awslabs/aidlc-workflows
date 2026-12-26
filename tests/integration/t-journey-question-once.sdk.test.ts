// covers: hook:aidlc-continue-workflow, file:skills/aidlc/SKILL.md
//
// t-journey-question-once.sdk.test.ts - a question the person has not answered
// yet is asked once, even when the end-of-turn reminder fires (live SDK).
//
// What a person hit without this: the agent showed a question, the turn ended
// before the person answered, AI-DLC's end-of-turn reminder fired, and the
// agent then asked the same question again (a picker after a question in chat
// on Claude Code; the question again in prose on Kiro CLI).
//
// The journey, in one live session:
//   seed:   one piece of work in progress, Feasibility started (state-mid-ideation).
//   turn 1: the person types `/aidlc "<unrelated new work>"`. The engine asks
//           where the new work goes (part of the current work, separate new
//           work, or a plan change) and the agent shows it in a picker, or
//           puts it in chat with its choices as a list. (The skill also lets
//           the agent offer the new work itself, as a Yes/No picker, before it
//           calls the engine; the journey takes any of them.) On a picker the
//           person picks "Chat about this" instead of an option (Claude Code's
//           own result for that button), so the question stays open and the
//           turn ends with nobody's answer recorded; in chat it is open anyway.
//   stop:   the real Stop hook runs at the end of turn 1. Either it sees the
//           open question and lets the turn end, or it re-feeds the turn with
//           the end-of-turn reminder, which must make the agent record the
//           question and end its turn without asking it again or going back to
//           Feasibility.
//   turn 2: the person answers in their own message: the number of the
//           option shown for separate new work (found by its label, or by the
//           description when the agent worded the label its own way), and
//           those words; the words alone when the question came in chat. The
//           drive stops when that work is created. When the
//           agent took the separate-work route without a plan, the engine asks
//           the plan next (its first time), and the person takes its first
//           option.
//
// Pass/fail reads only what the engine recorded, the pickers the person was
// shown, the times the engine's question was put in chat (newWorkAskedInChat:
// its number of choices, never its wording), and the Stop hook's own verdicts,
// NEVER the agent's prose:
//   - before the reply: asked once, by picker or in chat, the turn was let
//     through, and no answer was recorded (no answer, gate, or stage-finished
//     row; still one piece of work; Feasibility still in progress; no stage
//     handed to the agent); the picker offered separate new work; when the
//     engine asked, its own record says the question was still open when the
//     turn ended;
//   - after the reply: the new work was created from the person's answer; the
//     routing question was never handed out or put in chat again, and the only
//     picker was the plan question when the engine handed it out, once.
//
// It SPENDS TOKENS: driveAidlc drives the real /aidlc through the Claude Agent
// SDK. Gated on the claude CLI (calling driveAidlc marks the file
// SDK-dependent; the runner skips with a reason when claude is absent).

import {
  liveCaseTimeoutMs,
  LIVE_LONG_OPERATION_TIMEOUT_MS,
  remainingOperationTimeoutMs,
  fileCleanupReserveMs,
} from "../harness/test-budget.ts";
import { describe, expect, test } from "bun:test";
import { assertToolResultContains } from "../harness/assert.ts";
import { cleanupTestProject, setupIntegrationProject } from "../harness/fixtures.ts";
import { newWorkAskedInChat } from "../harness/golden-journey.ts";
import { expectPersonFirst } from "../harness/person-turns.ts";
import {
  type CapturedAskUserQuestion, driveAidlc, readAuditEvents, readStateFile, separateWorkOptionIndex,
} from "../harness/sdk-drive.ts";
import { readIntentRegistry, turnEndIsOpen } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

const TIMEOUT_S = Number.parseInt(process.env.AIDLC_TEST_TIMEOUT ?? String(LIVE_LONG_OPERATION_TIMEOUT_MS / 1000), 10);
const LIVE_WORK_TIMEOUT_MS = Number.isFinite(TIMEOUT_S) && TIMEOUT_S > 0
  ? TIMEOUT_S * 1000 : LIVE_LONG_OPERATION_TIMEOUT_MS;
const TEST_TIMEOUT_MS = liveCaseTimeoutMs(LIVE_WORK_TIMEOUT_MS);

// Unmistakably separate from the seeded widget work, so the engine asks where
// it goes instead of folding it into Feasibility.
const NEW_WORK =
  "build a standalone Python CLI that scrapes NOAA weather data and writes it to a SQLite database";
// The person's answer in their own message: the number of the option shown
// for separate new work (the skill leads it with "Yes"), and its words.
const SEPARATE = "it is a separate new piece of work";
// The engine's routing question, and a stage, as handed to the agent.
const ENGINE_ROUTING_ASK = /"ask_type":\s*"new-work-routing"/;
const RUN_STAGE = /"kind":\s*"run-stage"/;
// The engine's plan question.
const PLAN_OFFER = /"ask_type":\s*"scope-confirm"/;
// Printed only when new work is created (aidlc-utility.ts handleIntentCreate).
const CREATED = "State initialized:";

// Rows that record an answer or move the workflow on. None may appear before
// the person replies.
const ANSWER_ROWS = [
  "QUESTION_ANSWERED",
  "GATE_APPROVED",
  "GATE_REJECTED",
  "STAGE_AWAITING_APPROVAL",
  "STAGE_COMPLETED",
  "STAGE_SKIPPED",
  "SUMMARY_CONFIRMATION_RECORDED",
  "PLAN_APPROVAL_RECORDED",
];

const FEASIBILITY_IN_PROGRESS = /^- \[-\] feasibility\b/m;

// The option for separate new work, as the agent worded it (found by
// separateWorkOptionIndex, which t176 shares). The meaning is the agent's to
// word; the test checks the right option was offered and picks it by the
// picker's number.
function separateWorkReply(menu: CapturedAskUserQuestion | undefined): string {
  const at = separateWorkOptionIndex(menu?.questions[0]?.options ?? []);
  return at < 0 ? SEPARATE : `${at + 1}, ${SEPARATE}`;
}

function countRows(events: string[] | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events ?? []) counts.set(event, (counts.get(event) ?? 0) + 1);
  return counts;
}

// The option for separate new work in the pickers recorded on 10-08 and
// 10-10 (the label in the agent's words, the route in the description), and
// the two edges: a description that says "do not change the current work"
// beside the route, and one that negates the route on another option.
// Deterministic; the live journey below drives the real picker.
test("the separate option is found by its label or its description, never by a negated route", () => {
  const menu = (options: Array<{ label: string; description?: string }>): CapturedAskUserQuestion =>
    ({ questions: [{ question: "How should I handle it?", options }], answers: {} });
  expect(separateWorkReply(menu([{ label: "Yes - start a second intent" }, { label: "No, keep going" }]))).toBe(`1, ${SEPARATE}`);
  expect(separateWorkReply(menu([{ label: "Part of the active work" }, { label: "Separate new piece of work" }]))).toBe(`2, ${SEPARATE}`);
  for (const description of [
    "Set up the NOAA weather CLI as a new, separate piece of work (classic plan, 14 stages) without touching the current widget work.",
    "Start the NOAA CLI as a separate new piece of work (sized as \"classic\", ~14 stages) without changing the current widget work.",
    "Start the NOAA weather CLI as a separate new piece of work (classic plan, ~14 stages), leaving the current widget-feature work untouched.",
    "Create a separate new piece of work; do not change the active work.",
  ]) {
    expect(separateWorkReply(menu([
      { label: "Start it alongside", description },
      { label: "Part of current work", description: "Treat this as a continuation of the active widget-feature workflow." },
      { label: "Reshape current plan", description: "Interpret this as a request to change how the remaining widget-feature plan is shaped." },
    ])), description).toBe(`1, ${SEPARATE}`);
  }
  expect(separateWorkReply(menu([
    { label: "Fold it in", description: "Not a separate new piece of work: part of the current one." },
    { label: "Start it alongside", description: "Set it up as a separate piece of work beside the current one." },
  ]))).toBe(`2, ${SEPARATE}`);
});

describe("t-journey-question-once (sdk): a question still open at the end of a turn is asked once", () => {
  test(
    "the routing question left open by Chat about this: nothing is recorded or asked again before the person answers, and their answer is taken",
    async () => {
      const deadlineMs = Date.now() + TEST_TIMEOUT_MS;
      const proj = setupIntegrationProject({ withState: "state-mid-ideation.md", stripEnvScope: true });
      try {
        expect(readIntentRegistry(proj).length).toBe(1);
        expect(readStateFile(proj) ?? "").toMatch(FEASIBILITY_IN_PROGRESS);
        const seeded = countRows(readAuditEvents(proj));

        let replied = false;
        let firstMenu: CapturedAskUserQuestion | undefined;
        let atReply:
          | { rows: Map<string, number>; intents: number; state: string; engineAskOpen: boolean; reply: string }
          | undefined;
        const r = await driveAidlc(`/aidlc "${NEW_WORK}"`, {
          projectDir: proj,
          persistSession: true,
          captureStopHooks: true,
          // Every picker before the reply gets "Chat about this"; one after it
          // takes the separate-work option, else its first (the plan question's
          // go-ahead).
          chatAboutQuestionWhen: (menu) => {
            firstMenu ??= menu;
            return !replied;
          },
          answerScript: { kind: "byHeader", map: {}, fallback: { labelContains: "Separate" } },
          nextMessage: (turn) => {
            if (turn.turn !== 1) return undefined;
            atReply = {
              rows: countRows(readAuditEvents(proj)),
              intents: readIntentRegistry(proj).length,
              state: readStateFile(proj) ?? "",
              engineAskOpen: turnEndIsOpen(proj),
              reply: separateWorkReply(firstMenu),
            };
            replied = true;
            return atReply.reply;
          },
          stopAfterToolResult: { toolName: "Bash", resultIncludes: CREATED },
          timeoutMs: remainingOperationTimeoutMs(LIVE_WORK_TIMEOUT_MS, {
            deadlineMs, reserveMs: fileCleanupReserveMs(TEST_TIMEOUT_MS), phase: "integration SDK drive",
          }),
        });

        const turn1 = r.turns?.[0];
        expect(r.timedOut).toBe(false);
        expect(turn1, "turn 1 never ended, so the person never got to answer").toBeDefined();
        const shown = r.askedQuestions.slice(0, turn1!.askedQuestions).map((m) => m.questions.map((q) => q.question));

        // The person was asked once before they answered: the routing question,
        // in a picker or in chat (a list with every one of its choices).
        // The Stop hook verdicts say which path ended the turn (a reminder, or
        // the hook seeing the open question); the person's outcome is the same.
        const turn1Stops = (r.stopHooks ?? []).filter((s) => s.turn === 1);
        const inChat = newWorkAskedInChat(r.agentWords ?? []);
        const inChatFirst = inChat.filter((turn) => turn === 1).length;
        const lastWords = r.agentWords?.filter((words) => words.turn === 1).at(-1)?.text;
        expect(
          shown.length + inChatFirst,
          `pickers before the reply: ${JSON.stringify(shown)}; times in chat: ${inChatFirst}; the agent's last words before it: ` +
            `${JSON.stringify(lastWords)}; Stop hooks in turn 1: ${JSON.stringify(turn1Stops)}`,
        ).toBe(1);
        expect(turn1Stops.at(-1)?.blocked, "the end of turn 1 was never let through").toBe(false);
        if (shown.length > 0) {
          expect(atReply!.reply, `the picker shown offered no separate new work: ${JSON.stringify(firstMenu)}`).toMatch(/^\d+, /);
        }
        // When the engine asked the question (it has in every run so far), its
        // own record says the question was still open when the turn ended.
        const turn1Results = r.toolResults.slice(0, turn1!.toolResults).filter((t) => t.toolName === "Bash");
        if (turn1Results.some((t) => ENGINE_ROUTING_ASK.test(t.resultText))) {
          expect(atReply!.engineAskOpen, "the engine's question was not open when turn 1 ended").toBe(true);
        }

        // Nothing was answered or moved on in the person's place.
        const recorded = ANSWER_ROWS.filter((row) => (atReply!.rows.get(row) ?? 0) > (seeded.get(row) ?? 0));
        expectPersonFirst(recorded.length === 0, `rows recorded before the person answered: ${recorded.join(", ")}`);
        expect(atReply!.intents).toBe(1);
        expect(atReply!.state).toMatch(FEASIBILITY_IN_PROGRESS);
        expectPersonFirst(!turn1Results.some((t) => RUN_STAGE.test(t.resultText)), "a stage was handed to the agent before the person answered");

        // Their answer was taken as given: the separate work was created. The
        // routing question was not handed out again; the only picker after the
        // reply is the plan question, asked once when the engine handed it out.
        expect(r.stoppedAfterToolResult).toBe(true);
        assertToolResultContains(r, "Bash", CREATED);
        expect(readIntentRegistry(proj).length, `the person's reply: ${atReply!.reply}`).toBe(2);
        const afterReply = r.toolResults.slice(turn1!.toolResults).filter((t) => t.toolName === "Bash");
        expect(afterReply.filter((t) => ENGINE_ROUTING_ASK.test(t.resultText)).length, "routing questions handed out after the reply")
          .toBe(0);
        expect(inChat.length - inChatFirst, "times the routing question was put in chat after the reply").toBe(0);
        const planOffers = afterReply.filter((t) => PLAN_OFFER.test(t.resultText)).length;
        expect(planOffers, "plan questions handed out after the reply").toBeLessThanOrEqual(1);
        expect(r.askedQuestions.length - turn1!.askedQuestions, "pickers after the reply").toBe(planOffers);
      } finally {
        cleanupTestProject(proj);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
