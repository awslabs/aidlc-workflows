// covers: subcommand:aidlc-unit:push, subcommand:aidlc-unit:amend
//
// Where the lead does not read that a turned-down text was made on the version before their change: there is no later
// change, or it came after the push, so nobody kept anything over it. A text the builder took from the lead is no text of
// their own, and nothing is said of it. What is said where the change is
// missing is in t-unit-kept-text-lead-line.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupTeamBuild, fetchRecords, mergeOnHost, next, planWordAt, refundsTakenInClone, run, UNIT } from "../harness/team-build.ts";
import {
  amendmentsOf,
  changeTurnedDown,
  keepsText,
  type KeptText,
  leadChangesInput,
  leadReads,
  MADE_BEFORE_LINE,
  pastThisSecond,
  pushesUnit,
  REQUIREMENTS,
  sendsChange,
  SENT,
  sentWithoutItsVersion,
  STORE_CREDIT,
  type Taken,
  TURNED_DOWN_LINE,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const ORIGINAL = "# Requirements\n\nFR1 refunds.\n";
const PARTIAL = "\nFR2 partial amounts too.\n";
const UNIT_OF_WORK = "inception/units-generation/unit-of-work.md";

const copyOfRequirements = (taken: Taken) => join(taken.record, ...REQUIREMENTS.split("/"));

// alice's own edit of the requirements, never sent.
function editedUnsent(text: string): KeptText {
  const taken = refundsTakenInClone();
  writeFileSync(copyOfRequirements(taken), text);
  return { ...taken, copy: copyOfRequirements(taken) };
}

// The lead's change is put beside alice's text; then she writes `text` in her copy.
function besideThen(row: KeptText, change: string, text: string): void {
  leadChangesInput(row, change);
  next(row.alice);
  writeFileSync(row.copy, text);
}

// The lead's change after the push is on the Unit all the same.
function changesAfterwards(row: KeptText): void {
  leadChangesInput(row, STORE_CREDIT);
  expect(amendmentsOf(row.home, "refunds")).toBe(1);
}

describe("where the lead is not told that a text was kept over a later change of theirs", () => {
  const rows: Array<[name: string, reads: string[], build: () => Taken]> = [
    ["the lead changes nothing", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      return row;
    }],
    ["made on an earlier change of the lead's, and none after it", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()));
      keepsText(row, SENT);
      pushesUnit(row);
      return row;
    }],
    ["the same, sent on a release before", [TURNED_DOWN_LINE], () => {
      const taken = withThreeRules(refundsTakenInClone());
      pastThisSecond();
      const row = changeTurnedDown(taken, SENT, () => sentWithoutItsVersion(taken));
      keepsText(row, SENT);
      pushesUnit(row);
      return row;
    }],
    ["the lead changes that input, then puts the text from before back on the plan", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      for (const text of [STORE_CREDIT, ORIGINAL]) {
        leadChangesInput(row, text);
        next(row.alice);
      }
      pushesUnit(row);
      return row;
    }],
    ["the Unit was pushed before the lead's change", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      pastThisSecond();
      changesAfterwards(row);
      return row;
    }],
    ["the Unit was pushed before the lead's change, and its record is written again after it", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      pastThisSecond();
      changesAfterwards(row);
      pastThisSecond();
      writeFileSync(join(row.record, ...UNIT_OF_WORK.split("/")), "# Units of work\n\nrefunds (partial too), checkout-ui, reporting.\n");
      const other = run(UNIT, ["propose", "--input", "unit-of-work.md", "--person-words", "partial refunds unit"], row.alice);
      expect(other.status, other.out).toBe(0);
      fetchRecords(row.home.dir);
      return row;
    }],
    ["the lead's last change is an earlier one of the builder's own, approved", [TURNED_DOWN_LINE], () => {
      const taken = refundsTakenInClone();
      writeFileSync(copyOfRequirements(taken), SENT);
      sendsChange(taken);
      next(taken.home.dir);
      const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial"], taken.home.dir);
      expect(approved.status, approved.out).toBe(0);
      pastThisSecond();
      const more = `${SENT}FR2 in one currency.\n`;
      const row = changeTurnedDown(taken, more);
      keepsText(row, more);
      pushesUnit(row);
      return row;
    }],
    ["the Unit was done before the lead's change", [TURNED_DOWN_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      for (const host of [row.hosts["checkout-api"], row.hosts.billing]) mergeOnHost(host, "refunds", "squash");
      fetchRecords(row.home.dir);
      next(row.home.dir);
      expect(planWordAt(row.home, "refunds")).toMatchObject({ done: true });
      expect(readAuditShardEvents(row.home.dir).some((event) => event.event === "UNIT_MERGED" &&
        auditBlockField(event.block, "Unit") === "refunds")).toBe(true);
      pastThisSecond();
      changesAfterwards(row);
      return row;
    }],
    ["the lead's text is taken by hand, and a step follows", [], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      besideThen(row, STORE_CREDIT, STORE_CREDIT);
      next(row.alice);
      pushesUnit(row);
      return row;
    }],
    ["the lead's text is taken by hand, and the push comes straight after", [], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      besideThen(row, STORE_CREDIT, STORE_CREDIT);
      pushesUnit(row);
      return row;
    }],
    ["the lead's text is taken by hand with CRLF line ends, and the push comes straight after", [], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      besideThen(row, STORE_CREDIT, STORE_CREDIT.replace(/\n/g, "\r\n"));
      pushesUnit(row);
      return row;
    }],
    ["with no turn-down, the lead's text is taken by hand, and the push comes straight after", [], () => {
      const row = editedUnsent(`${ORIGINAL}${PARTIAL}`);
      besideThen(row, STORE_CREDIT, STORE_CREDIT);
      pushesUnit(row);
      return row;
    }],
    // The line stands as it is with no turn-down: it is the lead's only word that an edit never sent is in the build.
    ["with no turn-down, the lead's new version is beside theirs, and they put the two together", [MADE_BEFORE_LINE], () => {
      const row = editedUnsent(`${ORIGINAL}${PARTIAL}`);
      besideThen(row, STORE_CREDIT, `${STORE_CREDIT}${PARTIAL}`);
      next(row.alice);
      pushesUnit(row);
      return row;
    }],
    ["a new change waits in place of the one turned down, with the lead's version beside it", [MADE_BEFORE_LINE], () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      besideThen(row, STORE_CREDIT, `${SENT}FR2 in one currency.\n`);
      // An answer is bound to its change by the second it was sent in.
      pastThisSecond();
      sendsChange(row);
      pushesUnit(row);
      return row;
    }],
  ];
  for (const [name, reads, build] of rows) {
    test(`${name}: ${reads.length === 0 ? "nothing is said" : reads[0] === TURNED_DOWN_LINE ? "the turn-down line alone" : "the line as it was"}`, () => {
      expect(leadReads(build())).toEqual(reads);
    });
  }
});
