// covers: function:linesChanged, function:changeIsIn
//
// Whether one text's change is in another text already, by its lines and never by their meaning. A build's push says by
// it whether a kept text lacks the lead's change. Each line counts as often as it stands; where lines only went, the
// lines around them have to follow each other, so that a line of the builder's own in that place is not read as the
// change; blank lines, indents and line ends are no lines of a change.

import { describe, expect, test } from "bun:test";

const text = (...lines: string[]): string => `${lines.join("\n")}\n`;
const FR = text("# Requirements", "FR1 refunds.", "FR2 receipts.", "FR3 reports.");

describe("whether a change is in a text already", () => {
  const rows: Array<[name: string, before: string, after: string, copy: string, isIn: boolean]> = [
    ["a line that came is there, beside one of their own", FR, `${FR}FR4 alerts.\n`, `${FR}FR4 alerts.\nFR9 mine.\n`, true],
    ["a line that came is not there", FR, `${FR}FR4 alerts.\n`, `${FR}FR9 mine.\n`, false],
    ["a line reworded, and theirs has the new words", FR, FR.replace("FR3 reports.", "FR3 monthly reports."),
      FR.replace("FR1 refunds.", "FR1 refunds, partial too.").replace("FR3 reports.", "FR3 monthly reports."), true],
    ["a line reworded, and theirs has the old words", FR, FR.replace("FR3 reports.", "FR3 monthly reports."),
      FR.replace("FR1 refunds.", "FR1 refunds, partial too."), false],
    ["a line reworded, and theirs has both", FR, FR.replace("FR3 reports.", "FR3 monthly reports."), `${FR}FR3 monthly reports.\n`, false],
    ["two lines drawn into one, and theirs too", FR, text("# Requirements", "FR1 refunds.", "FR2 receipts and reports."),
      text("# Requirements", "FR1 refunds.", "FR2 receipts and reports.", "FR9 mine."), true],
    ["a line went, and theirs has it no more", FR, FR.replace("FR2 receipts.\n", ""), `${FR.replace("FR2 receipts.\n", "")}FR9 mine.\n`, true],
    ["a line went that theirs has reworded", FR, FR.replace("FR2 receipts.\n", ""), FR.replace("FR2 receipts.", "FR2 receipts by mail."), false],
    ["the first line went, and theirs begins as the lead's", FR, FR.replace("# Requirements\n", ""), `${FR.replace("# Requirements\n", "")}FR9 mine.\n`, true],
    ["the first line went that theirs has reworded", FR, FR.replace("# Requirements\n", ""), FR.replace("# Requirements", "# What we need"), false],
    ["the last line went, and theirs ends as the lead's", FR, FR.replace("FR3 reports.\n", ""),
      FR.replace("FR3 reports.\n", "").replace("FR1 refunds.", "FR1 refunds, partial too."), true],
    ["the last line went that theirs has reworded", FR, FR.replace("FR3 reports.\n", ""), FR.replace("FR3 reports.", "FR3 reports by mail."), false],
    ["one of two equal lines went, and theirs has one", text("a", "same", "b", "same", "c"), text("a", "same", "b", "c"), text("a", "same", "b", "c", "mine"), true],
    ["one of two equal lines went, and theirs has both", text("a", "same", "b", "same", "c"), text("a", "same", "b", "c"),
      text("a", "same", "b", "same", "c", "mine"), false],
    ["a second equal line came, and theirs has one", text("a", "same", "b", "c"), text("a", "same", "b", "same", "c"), text("a", "same", "b", "c", "mine"), false],
    ["a second equal line came, and theirs has both", text("a", "same", "b", "c"), text("a", "same", "b", "same", "c"),
      text("a", "same", "b", "same", "c", "mine"), true],
    ["the same line went in two like places, and theirs lost it in one", text("a", "x", "b", "a", "x", "b"), text("a", "b", "a", "b"),
      text("a", "b", "a", "x reworded", "b"), false],
    ["a line moved, and theirs has it where it was", FR, text("# Requirements", "FR3 reports.", "FR1 refunds.", "FR2 receipts."), `${FR}FR9 mine.\n`, false],
    ["a line reworded and another moved, and theirs has the new words only", FR,
      text("# Requirements", "FR3 reports.", "FR1 refunds, whole only.", "FR2 receipts."), `${FR.replace("FR1 refunds.", "FR1 refunds, whole only.")}FR9 mine.\n`, false],
    ["only blank lines, indents and line ends changed", FR, FR.replace(/\n/g, "\r\n\r\n").replace("FR2", "  FR2"), FR.replace("FR1 refunds.", "FR1 mine."), true],
    ["the change is in theirs with other line ends", FR, `${FR}FR4 alerts.\n`, `${FR}FR4 alerts.\nFR9 mine.\n`.replace(/\n/g, "\r\n"), true],
    ["a line that came is there with another indent", FR, `${FR}FR4 alerts.\n`, `${FR.replace("FR1 refunds.", "FR1 mine.")}  FR4 alerts.\n`, true],
    ["the last line went, and theirs has it no more but ends with one of their own", FR, FR.replace("FR3 reports.\n", ""),
      `${FR.replace("FR3 reports.\n", "")}FR9 mine.\n`, false],
    ["a line moved, and theirs has it where the lead put it", FR, text("# Requirements", "FR3 reports.", "FR1 refunds.", "FR2 receipts."),
      text("# Requirements", "FR3 reports.", "FR1 mine.", "FR2 receipts."), true],
    ["a line moved, and theirs has it nowhere", FR, text("# Requirements", "FR3 reports.", "FR1 refunds.", "FR2 receipts."),
      FR.replace("FR3 reports.", "FR3 mine."), false],
  ];
  for (const [name, before, after, copy, isIn] of rows) {
    test(`${name}: ${isIn ? "it is in" : "it is missing"}`, async () => {
      const { changeIsIn, linesChanged } = await import("../../dist/claude/.claude/tools/aidlc-unit.ts");
      expect(changeIsIn(linesChanged(before, after), copy)).toBe(isIn);
    });
  }

  // The limit of counting lines: it does not say where one stands. Rare where every requirement line carries its own id,
  // not rare where one attribute line stands under each requirement and two people set it to the same value.
  const RATED = text("FR1 refunds.", "Priority: Should", "FR2 receipts.", "Priority: Should");
  const repeats: Array<[name: string, before: string, after: string, copy: string]> = [
    ["the lead rates one requirement, and theirs has the same rating at another", RATED,
      text("FR1 refunds.", "Priority: Must", "FR2 receipts.", "Priority: Should"), text("FR1 refunds.", "Priority: Should", "FR2 receipts.", "Priority: Must")],
    ["the lead adds a rating to one requirement, and theirs has it at one of their own", FR,
      FR.replace("FR2 receipts.\n", "FR2 receipts.\nPriority: Must\n"), `${FR}FR9 mine.\nPriority: Must\n`],
  ];
  for (const [name, before, after, copy] of repeats) {
    test(`a line that repeats: ${name}: it is missing, and counts as in`, async () => {
      const { changeIsIn, linesChanged } = await import("../../dist/claude/.claude/tools/aidlc-unit.ts");
      expect(changeIsIn(linesChanged(before, after), copy)).toBe(true);
    });
  }

  test("texts too long to be laid side by side give no lines, and in doubt the change is not said to be in", async () => {
    const { changeIsIn, linesChanged } = await import("../../dist/claude/.claude/tools/aidlc-unit.ts");
    const long = Array.from({ length: 2_001 }, (_, at) => `line ${at}`).join("\n");
    expect(linesChanged(long, `${long}\nFR4 alerts.`)).toBeNull();
    expect(changeIsIn(null, `${long}\nFR4 alerts.`)).toBe(false);
  });
});
