// covers: stage:inception/units-generation, function:summaryConfirmationContentHash
//
// #4560. Units Generation asked for its plan approval after the summary
// confirmation and did not say where to record it. An agent that wrote it
// under its own heading after the Consolidated Summary Confirmation had the
// stage's review refused ("unsupported H2 heading"), and moving it into a
// `Q<n>` after the summary needed the summary confirmed a second time. Step 4
// now asks the plan approval as the last ordinary `## Q<n>`, before the
// summary, so the one confirmation covers it and the review accepts the file.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { summaryConfirmationContentHash } from "../../core/tools/aidlc-lib.ts";

const STAGE = join(import.meta.dir, "../../core/aidlc-common/stages/inception/units-generation.md");

function step(n: number): string {
  const text = readFileSync(STAGE, "utf-8").replace(/\r\n/g, "\n");
  const start = text.indexOf(`### Step ${n}:`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n### ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

const QUESTIONS = [
  "# Units Generation Questions",
  "",
  "## Q1. [Architect] Unit boundary strategy",
  "",
  "A. By service",
  "B. By feature",
  "X. Other (please specify)",
  "",
  "[Answer]: A",
  "",
];

const SUMMARY = [
  "## Consolidated Summary Confirmation",
  "",
  "- Units are split by service.",
  "- Plan approved: 4 service Units, no cycles.",
  "",
  "Does this all look correct before I generate the artifact?",
  "",
  "- Looks correct",
  "- Request changes",
  "",
  "[Answer]: Looks correct",
  "",
];

const planQuestion = (answer: string): string[] => [
  "## Q2. Decomposition plan approval",
  "",
  "4 service Units, split by service, no cycles.",
  "",
  "A. Approve Plan",
  "B. Revise Plan",
  "X. Other (please specify)",
  "",
  `[Answer]: ${answer}`,
  "",
];

describe("Units Generation records its plan approval where the summary check accepts it", () => {
  test("1: Step 4 asks the plan approval as the next Q<n>, before the Consolidated Summary Confirmation", () => {
    const four = step(4);
    expect(four).toContain("`units-generation-questions.md`");
    expect(four).toContain("next `## Q<n>`");
    expect(four).toContain("before the Consolidated Summary Confirmation");
    expect(four).toContain("Never add the plan approval after a Consolidated Summary Confirmation");
    expect(four).toContain("when the plan approval is not there yet, ask it before the Consolidated Summary Confirmation");
    expect(four).toContain("that one confirmation covers the plan");
  });

  test("2: Step 3 holds the consolidated summary until the plan approval is answered", () => {
    expect(step(3)).toContain("hold its consolidated summary until Step 4's plan approval is answered");
  });

  test("3: the shape Step 4 describes passes the summary check, and the confirmation covers the plan answer", () => {
    const approved = [...QUESTIONS, ...planQuestion("A"), ...SUMMARY].join("\n");
    const digest = summaryConfirmationContentHash(approved);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    // The plan answer is inside the confirmed content: changing it changes the digest.
    const revised = [...QUESTIONS, ...planQuestion("B"), ...SUMMARY].join("\n");
    expect(summaryConfirmationContentHash(revised)).not.toBe(digest);
  });

  test("4: the shapes from the issue stay refused or need a new confirmation", () => {
    const ownHeading = [
      ...QUESTIONS,
      ...SUMMARY,
      "## Decomposition Plan Approval",
      "",
      "[Answer]: Approve Plan",
      "",
    ].join("\n");
    expect(() => summaryConfirmationContentHash(ownHeading)).toThrow(
      'unsupported H2 heading "Decomposition Plan Approval" after the consolidated summary',
    );
    // A Q<n> after the summary is accepted, but it is part of the hashed
    // content, so the earlier confirmation no longer matches the file.
    const confirmed = summaryConfirmationContentHash([...QUESTIONS, ...SUMMARY].join("\n"));
    const afterSummary = [...QUESTIONS, ...SUMMARY, ...planQuestion("A")].join("\n");
    expect(summaryConfirmationContentHash(afterSummary)).not.toBe(confirmed);
  });
});
