// covers: function:countQuestions
//
// t412-question-count - one rule says what a question in a stage's questions
// file is, for the status line and the run report alike: an `[Answer]:` tag at
// the start of a line, outside the consolidated summary confirmation.

import { describe, expect, test } from "bun:test";
import { countQuestions } from "../../dist/claude/.claude/tools/aidlc-questions.ts";

const FILE = [
  "# Requirements Analysis — Questions",
  "",
  "## Q1. [Product owner] First?",
  "A. Yes",
  "X. Other (please specify)",
  "",
  "[Answer]: A",
  "",
  "## Q2. [Developer] Second?",
  "The tag `[Answer]:` quoted in prose is not a question.",
  "",
  "[Answer]: ",
  "",
  "## Q3. Third?",
  "",
  "[Answer]: ____",
  "",
  "## Consolidated Summary Confirmation",
  "",
  "[Answer]: Looks correct",
  "",
].join("\n");

describe("countQuestions", () => {
  test("counts line-start tags, answered or blank, and skips the summary confirmation", () => {
    expect(countQuestions(FILE)).toEqual({ total: 3, answered: 1 });
  });
  test("reads CRLF files the same", () => {
    expect(countQuestions(FILE.replace(/\n/g, "\r\n"))).toEqual({ total: 3, answered: 1 });
  });
  test("a plan approval counts for the gate line and not for the run report", () => {
    const plan = `${FILE}\n## Plan Approval\n\nApprove the plan?\n\n[Answer]: Approve Plan\n`;
    expect(countQuestions(plan)).toEqual({ total: 4, answered: 2 });
    expect(countQuestions(plan, { approvals: false })).toEqual({ total: 3, answered: 1 });
    expect(countQuestions("## Plan Approval\n\n[Answer]: \n", { approvals: false })).toEqual({ total: 0, answered: 0 });
  });
  test("a file with no tag has no question", () => {
    expect(countQuestions("# Notes\n\nNothing asked.\n")).toEqual({ total: 0, answered: 0 });
  });
});
