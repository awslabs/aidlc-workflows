// covers: function:resolveStageAnswerMode, cli:aidlc-log(answer)
//
// A person says once, in their own words at the first stage's mode question,
// to use the recommended answers there and for the later stages too, then
// approves each gate. With no model (tests/harness/scope-run.ts): the feature
// scope, with summary confirmation on (its default) and off, through the third
// stage with questions. Every stage's answers stand on that one message, with
// no refusal, however many decisions came since; the mode question is asked
// once; each gate keeps the person's own "Approve". A live run met the
// opposite: from two decisions on, every later stage's answer was refused as
// spent.

import { afterAll, expect, test } from "bun:test";
import {
  auditEvents,
  cleanupScopeProjects,
  type Directive,
  field,
  runScope,
  SCOPE_RUN_TIMEOUT_MS,
} from "../harness/scope-run.ts";

afterAll(cleanupScopeProjects);

const WORDS = "Use your recommended answers here, and for the later stages too.";

function chooseForMeRun(flags: string[]) {
  let proj = "";
  const answeredStages = (): number => {
    try {
      return new Set(auditEvents(proj)
        .filter((row) => row.event === "QUESTION_ANSWERED" && (field(row.block, "Details") ?? "").startsWith("Q1:"))
        .map((row) => field(row.block, "Stage"))).size;
    } catch {
      return 0;
    }
  };
  const run = runScope("feature", {
    flags,
    answers: { questionMode: () => WORDS },
    prepare: (p) => { proj = p; },
    until: (d: Directive) => d.kind === "run-stage" && answeredStages() >= 3,
  });
  const rows = auditEvents(run.proj);
  const mode = rows.find((row) => row.event === "QUESTION_ANSWERED" && field(row.block, "Details") === "Use your recommendations");
  expect(mode, "the way they asked for is recorded").toBeDefined();
  const message = field(mode!.block, "Message Id");
  expect(message).not.toBeNull();
  expect(field(mode!.block, "Person Reply")).toBe(WORDS);
  const answered = rows.filter((row) => row.event === "QUESTION_ANSWERED" &&
    (field(row.block, "Details") ?? "").startsWith("Q1:"));
  expect(answered.map((row) => field(row.block, "Stage"))).toHaveLength(3);
  for (const row of answered) {
    expect(field(row.block, "Message Id")).toBe(message);
    expect(field(row.block, "Answer Source")).toBe("chosen by the agent, reading their message");
    expect(field(row.block, "Person Reply")).toBe(WORDS);
  }
  const [first, ...later] = answered.map((row) => field(row.block, "Stage")!);
  for (const stage of later) {
    const started = rows.filter((row) => row.event === "STAGE_STARTED" && field(row.block, "Stage") === stage).at(-1);
    expect(field(started!.block, "Answer Mode")).toBe(`recommended (reused from ${first})`);
  }
  expect(rows.filter((row) => row.event === "ERROR_LOGGED")).toHaveLength(0);
  expect(rows.filter((row) => row.event === "DECISION_RECORDED" &&
    (field(row.block, "Decision") ?? "").startsWith("How would you like to answer"))).toHaveLength(1);
  const gates = rows.filter((row) => row.event === "GATE_APPROVED" && field(row.block, "User Input") !== null);
  expect(gates.length).toBeGreaterThanOrEqual(2);
  for (const gate of gates) expect(field(gate.block, "Person Reply")).toBe("Approve");
  return rows;
}

test("said once for the later stages too: three stages answered on it, summary confirmation on", () => {
  const rows = chooseForMeRun([]);
  expect(rows.some((row) => row.event === "SUMMARY_CONFIRMATION_RECORDED")).toBe(true);
}, SCOPE_RUN_TIMEOUT_MS);

test("said once for the later stages too: three stages answered on it, summary confirmation off", () => {
  const rows = chooseForMeRun(["--summary-confirmation", "off"]);
  expect(rows.some((row) => row.event === "SUMMARY_CONFIRMATION_RECORDED")).toBe(false);
}, SCOPE_RUN_TIMEOUT_MS);
