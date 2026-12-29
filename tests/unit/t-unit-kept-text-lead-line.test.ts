// covers: subcommand:aidlc-unit:push, subcommand:aidlc-unit:amend
//
// What the lead reads of a text a builder kept after the lead's no, where a later change of the lead's reached the build
// and is not in that text: that the copy pushed was not the same as theirs, then that it was made on the version before
// their change. Where the second is not said is in t-unit-kept-text-not-said.test.ts; the builder's side of a turn-down in
// t-unit-shared-input-change.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTeamBuild, next, refundsTaken, refundsTakenInClone } from "../harness/team-build.ts";
import {
  changeTurnedDown,
  keepsText,
  type KeptText,
  leadChangesInput,
  leadReads,
  MADE_BEFORE_LINE,
  pastThisSecond,
  pushesUnit,
  SENT,
  sentWithoutItsVersion,
  STORE_CREDIT,
  THREE_RULES,
  TURNED_DOWN_LINE,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// The lead's change reaches the build, and alice pushes with her own text.
function changedThenPushed(row: KeptText, text: string): KeptText {
  leadChangesInput(row, text);
  next(row.alice);
  pushesUnit(row);
  return row;
}

describe("a text kept after the lead's no, without the lead's later change", () => {
  const rows: Array<[name: string, build: () => KeptText]> = [
    ["the text sent is put back, then the lead changes that input", () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      changedThenPushed(row, STORE_CREDIT);
      expect(readFileSync(row.copy, "utf-8")).toBe(SENT);
      return row;
    }],
    ["the same, in a workspace with no remote", () => {
      const row = changeTurnedDown(refundsTaken());
      keepsText(row, SENT);
      return changedThenPushed(row, STORE_CREDIT);
    }],
    ["a text near the one sent is put back, then the lead changes that input", () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, "# Requirements\n\nFR1 refunds, partial ones too.\n");
      return changedThenPushed(row, STORE_CREDIT);
    }],
    ["the copy was edited again after the send, then the lead changes that input", () => {
      const row = changeTurnedDown(refundsTakenInClone());
      writeFileSync(row.copy, `${SENT}FR2 in one currency.\n`);
      next(row.alice);
      return changedThenPushed(row, STORE_CREDIT);
    }],
    ["the no and the lead's change are heard at one look, then the text sent is put back over the lead's", () => {
      const row = changeTurnedDown(refundsTakenInClone());
      leadChangesInput(row, STORE_CREDIT);
      keepsText(row, SENT);
      expect(existsSync(`${row.copy.replace(/\.md$/, "")}.from-lead.md`)).toBe(false);
      pushesUnit(row);
      return row;
    }],
    ["the lead changes that input while the change waits, then says no; the text sent is put back over the lead's", () => {
      const taken = refundsTakenInClone();
      const row = changeTurnedDown(taken, SENT, () => leadChangesInput(taken, STORE_CREDIT));
      keepsText(row, SENT);
      pushesUnit(row);
      return row;
    }],
    ["made on an earlier change of the lead's, then the lead changes another line", () => {
      const own = THREE_RULES.replace("FR1 refunds.", "FR1 refunds, partial amounts too.");
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()), own);
      keepsText(row, own);
      return changedThenPushed(row, THREE_RULES.replace("FR3 reports.", "FR3 monthly reports."));
    }],
    ["the lead takes away a line that the kept text has rewritten", () => {
      const own = THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail.");
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()), own);
      keepsText(row, own);
      return changedThenPushed(row, THREE_RULES.replace("FR2 receipts.\n\n", ""));
    }],
    ["sent on a release before, turned down after the update, then the lead changes that input", () => {
      const taken = refundsTakenInClone();
      const row = changeTurnedDown(taken, SENT, () => sentWithoutItsVersion(taken));
      const engine = join(row.record, ".aidlc-engine");
      for (const mark of readdirSync(engine).filter((name) => name.startsWith("unit-propose-"))) rmSync(join(engine, mark));
      next(row.alice);
      return changedThenPushed(row, STORE_CREDIT);
    }],
    ["pushed before the lead's change and again after it", () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      pastThisSecond();
      leadChangesInput(row, STORE_CREDIT);
      next(row.alice);
      pushesUnit(row, true);
      return row;
    }],
  ];
  for (const [name, build] of rows) {
    test(`${name}: the lead reads both, the turn-down first, once`, () => {
      expect(leadReads(build())).toEqual([TURNED_DOWN_LINE, MADE_BEFORE_LINE]);
    });
  }
});
