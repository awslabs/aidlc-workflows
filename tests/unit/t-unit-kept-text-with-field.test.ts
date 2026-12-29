// covers: subcommand:aidlc-unit:push
//
// What only the builder's computer knows about a text kept after the lead's no: which of the lead's texts had arrived
// there when the Unit was pushed, and whether that change is missing in the text it was built with. The push puts it on
// the Unit's record (`kept_over`), and the lead reads that the text was made on the version before their change only
// where it is there: not by the times of two computers, and not where the change is in the text or had not arrived.
// The cases that need no such word are in t-unit-kept-text-lead-line.test.ts and t-unit-kept-text-not-said.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { textFingerprint } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  ENV,
  fetchRecords,
  git,
  next,
  personsChat,
  planFrom,
  recordAt,
  recordHostOf,
  refundsTakenInClone,
  run,
  takeIn,
  tempDir,
  UNIT,
} from "../harness/team-build.ts";
import {
  changeTurnedDown,
  homeCopyOf,
  keepsText,
  type KeptText,
  LEAD_CHAT,
  leadChangesInput,
  leadReads,
  MADE_BEFORE_LINE,
  notices,
  pastThisSecond,
  pushesUnit,
  REQUIREMENTS,
  sendsChange,
  SENT,
  sentWithoutItsVersion,
  STORE_CREDIT,
  THREE_RULES,
  TURNED_DOWN_LINE,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const ORIGINAL = "# Requirements\n\nFR1 refunds.\n";
const PARTIAL = "\nFR2 partial amounts too.\n";
const RECEIPTS = `${STORE_CREDIT}\nFR5 receipts.\n`;
const TWO_REWORDED = THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail.").replace("FR3 reports.", "FR3 monthly reports.");
const LONG = `# Requirements\n${Array.from({ length: 2_000 }, (_, at) => `Rule ${at}.\n`).join("")}`;
const besideOf = (copy: string): string => `${copy.replace(/\.md$/, "")}.from-lead.md`;

// The text sent is kept after the no, and the lead's change is put beside it.
function keptWithChangeBeside(change = STORE_CREDIT): KeptText {
  const row = changeTurnedDown(refundsTakenInClone());
  keepsText(row, SENT);
  leadChangesInput(row, change);
  next(row.alice);
  expect(existsSync(besideOf(row.copy))).toBe(true);
  return row;
}

// alice writes `text` in her copy, and a step follows.
function writes(row: KeptText, text: string): void {
  writeFileSync(row.copy, text);
  next(row.alice);
}

// A second computer's notes begin at the take, so the version noted there is older than the one the change was made on.
function madeOnLaterTextThenAtSecondComputer(): KeptText {
  const taken = refundsTakenInClone();
  leadChangesInput(taken, STORE_CREDIT);
  next(taken.alice);
  const own = `${STORE_CREDIT}${PARTIAL}`;
  const kept = changeTurnedDown(taken, own);
  keepsText(kept, own);
  const row = atSecondComputer(kept);
  expect(readFileSync(row.copy, "utf-8")).toBe(own);
  rmSync(besideOf(row.copy), { force: true });
  return row;
}

// The push from a computer whose clock is `hours` off.
function pushesByClock({ alice, record, home }: KeptText, hours: number): void {
  codeGenerated(alice, record);
  const date = `@${Math.floor(Date.now() / 1_000) + hours * 3_600} +0000`;
  const sent = run(UNIT, ["push"], alice, { ...ENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
  expect(sent.status, sent.out).toBe(0);
  fetchRecords(home.dir);
}

type PushedRecord = { proposals: Array<{ taken?: string }>; result: { kept_edits?: string[]; kept_over?: unknown } };

// The Unit's record made again by plain git, with `change` made to what the push wrote.
function recordMadeAgain({ home }: KeptText, change: (json: PushedRecord) => void): void {
  const host = recordHostOf(home, "refunds");
  const ref = `refs/aidlc/claims/${home.id8}/refunds`;
  const scratch = tempDir("record-before");
  git(scratch, ["init", "-q"]);
  git(scratch, ["config", "user.name", "alice"]);
  git(scratch, ["config", "user.email", "alice@example.test"]);
  git(scratch, ["fetch", "-q", host, `${ref}:refs/tip`]);
  git(scratch, ["read-tree", "refs/tip"]);
  const json = JSON.parse(git(scratch, ["show", "refs/tip:unit.json"])) as PushedRecord;
  expect(json.result.kept_edits).toEqual([REQUIREMENTS]);
  change(json);
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: scratch, input: `${JSON.stringify(json, null, 2)}\n`, encoding: "utf-8" });
  git(scratch, ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},unit.json`]);
  const subject = git(scratch, ["log", "-1", "--format=%s", "refs/tip"]);
  git(scratch, ["push", "-q", host, `${git(scratch, ["commit-tree", git(scratch, ["write-tree"]), "-p", "refs/tip", "-m", subject])}:${ref}`]);
  fetchRecords(home.dir);
}

// As a release before writes it: no word of the version a change was made on, and none of a text kept over a newer one.
function asReleaseBefore(row: KeptText): void {
  recordMadeAgain(row, (json) => {
    for (const proposal of json.proposals) delete proposal.taken;
    delete json.result.kept_over;
  });
}

// alice's build carried on at a second computer: what its clone brings is all it has.
function atSecondComputer(row: KeptText): KeptText {
  git(row.alice, ["add", "-A", "aidlc"]);
  git(row.alice, ["commit", "-q", "-m", "refunds build"]);
  git(row.alice, ["push", "-q", "origin", "HEAD:main"]);
  const laptop = cloneOf(row.home.remote, "alice");
  for (const [name, host] of Object.entries(row.hosts)) cloneCode(host, laptop, name, "alice");
  expect(takeIn("payments", ["refunds", ...planFrom(row.home)], laptop).json).toMatchObject({ resumed: true });
  fetchRecords(laptop);
  next(laptop);
  return { ...row, alice: laptop, record: join(laptop, relative(row.alice, row.record)), copy: join(laptop, relative(row.alice, row.copy)) };
}

describe("a text kept after the lead's no, by what the builder's push says of it", () => {
  // `over`: the lead's text the record says the builder's was kept over; null where it says none.
  const rows: Array<[name: string, over: string | null, build: () => KeptText]> = [
    ["their change is written into the lead's new version", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      leadChangesInput(row, STORE_CREDIT);
      keepsText(row, `${STORE_CREDIT}${PARTIAL}`);
      pushesUnit(row);
      return row;
    }],
    ["a new edit on the lead's new version, which their copy took in", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      next(row.alice);
      leadChangesInput(row, STORE_CREDIT);
      keepsText(row, `${STORE_CREDIT}\nFR2 in one currency.\n`);
      pushesUnit(row);
      return row;
    }],
    ["the lead's new version is beside theirs, and they put the two together", null, () => {
      const row = keptWithChangeBeside();
      writes(row, `${STORE_CREDIT}${PARTIAL}`);
      pushesUnit(row);
      return row;
    }],
    ["the lead takes a line away, and they take it out of their own text too", null, () => {
      const own = THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail.");
      const without = THREE_RULES.replace("FR2 receipts.\n\n", "");
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()), own);
      keepsText(row, own);
      leadChangesInput(row, without);
      next(row.alice);
      writes(row, `${without}\nFR4 partial amounts too.\n`);
      pushesUnit(row);
      return row;
    }],
    ["the lead's change had not arrived when the Unit was pushed", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      leadChangesInput(row, STORE_CREDIT);
      pushesUnit(row);
      return row;
    }],
    ["two changes: the first is in their text, the second had not arrived", null, () => {
      const row = keptWithChangeBeside();
      writes(row, `${STORE_CREDIT}${PARTIAL}`);
      leadChangesInput(row, RECEIPTS);
      pushesUnit(row);
      return row;
    }],
    ["pushed without the change, then with it: the first push leaves nothing behind", null, () => {
      const row = keptWithChangeBeside();
      pushesUnit(row);
      writes(row, `${STORE_CREDIT}${PARTIAL}`);
      pushesUnit(row, true);
      return row;
    }],
    ["the builder's clock is an hour ahead, and the lead changes that input after the push", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesByClock(row, 1);
      pastThisSecond();
      leadChangesInput(row, STORE_CREDIT);
      return row;
    }],
    ["the lead's text beside theirs was edited, so it is no text of the lead's", null, () => {
      const row = keptWithChangeBeside();
      writeFileSync(besideOf(row.copy), `${STORE_CREDIT}\nMy notes on it.\n`);
      pushesUnit(row);
      return row;
    }],
    ["the lead's text beside theirs was deleted after the last step", null, () => {
      const row = keptWithChangeBeside();
      rmSync(besideOf(row.copy));
      pushesUnit(row);
      return row;
    }],
    // Two texts of this length are not laid side by side, so whether the change is missing is not known.
    ["the lead's texts are too long to be compared, and the change is missing", null, () => {
      const taken = refundsTakenInClone();
      leadChangesInput(taken, LONG);
      next(taken.alice);
      const own = `${LONG}FR9 mine.\n`;
      const row = changeTurnedDown(taken, own);
      keepsText(row, own);
      leadChangesInput(row, LONG.replace("Rule 7.", "Rule 7, for everyone."));
      next(row.alice);
      expect(existsSync(besideOf(row.copy))).toBe(true);
      pushesUnit(row);
      return row;
    }],
    ["pushed by a release before, which says none", null, () => {
      const row = keptWithChangeBeside();
      pushesUnit(row);
      asReleaseBefore(row);
      return row;
    }],
    // With no version on the change and none of the lead's texts beside theirs, nothing says what it was made on.
    ["sent on a release before, and the lead's change went into their copy before they put their own text back", null, () => {
      const taken = refundsTakenInClone();
      const row = changeTurnedDown(taken, SENT, () => sentWithoutItsVersion(taken));
      writes(row, ORIGINAL);
      pastThisSecond();
      leadChangesInput(row, STORE_CREDIT);
      next(row.alice);
      expect(readFileSync(row.copy, "utf-8")).toBe(STORE_CREDIT);
      writes(row, SENT);
      expect(existsSync(besideOf(row.copy))).toBe(false);
      pushesUnit(row);
      return row;
    }],
    // Nothing at the second computer says which version such a change was made on, and what is not known is not said.
    ["sent on a release before, and pushed from a second computer, which has the lead's text beside theirs", null, () => {
      const taken = refundsTakenInClone();
      const kept = changeTurnedDown(taken, SENT, () => sentWithoutItsVersion(taken));
      keepsText(kept, SENT);
      pastThisSecond();
      leadChangesInput(kept, STORE_CREDIT);
      next(kept.alice);
      const row = atSecondComputer(kept);
      expect(readFileSync(besideOf(row.copy), "utf-8")).toBe(STORE_CREDIT);
      pushesUnit(row);
      return row;
    }],
    ["pushed from a second computer with nothing beside theirs, their change made on a later text of the lead's than the take", null, () => {
      const row = madeOnLaterTextThenAtSecondComputer();
      pushesUnit(row);
      return row;
    }],
    ["the same, and the lead changes that input once more, which had not arrived: the take's text is no newer one", null, () => {
      const row = madeOnLaterTextThenAtSecondComputer();
      leadChangesInput(row, RECEIPTS);
      pushesUnit(row);
      return row;
    }],
    // Their copy there was never told of it: the look finds the version of the take on the plan, and nothing is new to it.
    ["the same, and the lead puts the take's text back, which no look there puts beside theirs or says", null, () => {
      const row = madeOnLaterTextThenAtSecondComputer();
      leadChangesInput(row, ORIGINAL);
      next(row.alice);
      expect(existsSync(besideOf(row.copy))).toBe(false);
      pushesUnit(row);
      return row;
    }],
    ["an old text of the lead's still lies beside a copy whose next change was made on a later one; the one after had not arrived", null, () => {
      const first = keptWithChangeBeside();
      writes(first, STORE_CREDIT);
      leadChangesInput(first, RECEIPTS);
      next(first.alice);
      // An answer is bound to its change by the second it was sent in.
      pastThisSecond();
      const own = `${RECEIPTS}${PARTIAL}`;
      const row = changeTurnedDown(first, own);
      keepsText(row, own);
      expect(readFileSync(besideOf(row.copy), "utf-8")).toBe(STORE_CREDIT);
      leadChangesInput(row, THREE_RULES);
      pushesUnit(row);
      return row;
    }],
    // A text that stands twice in the plan's history counts where it last stood: the change taken back is no newer one.
    ["the lead takes the change beside theirs back, then changes that input again, which had not arrived", null, () => {
      const row = keptWithChangeBeside();
      leadChangesInput(row, ORIGINAL);
      next(row.alice);
      expect(readFileSync(besideOf(row.copy), "utf-8")).toBe(STORE_CREDIT);
      leadChangesInput(row, RECEIPTS);
      pushesUnit(row);
      return row;
    }],
    ["their change was made on a later text than the take, then the lead puts the take's text back: that is missing", ORIGINAL, () => {
      const taken = refundsTakenInClone();
      leadChangesInput(taken, RECEIPTS);
      next(taken.alice);
      const own = `${RECEIPTS}${PARTIAL}`;
      const row = changeTurnedDown(taken, own);
      keepsText(row, own);
      leadChangesInput(row, ORIGINAL);
      next(row.alice);
      expect(readFileSync(besideOf(row.copy), "utf-8")).toBe(ORIGINAL);
      pushesUnit(row);
      return row;
    }],
    // The builder's own text, approved, is no change of the lead's: "made on the version before your change" would be untrue of it.
    ["the lead's last text is an earlier one of the builder's own, approved, and the text they kept leaves it out", null, () => {
      const taken = refundsTakenInClone();
      writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), SENT);
      sendsChange(taken);
      next(taken.home.dir);
      const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial"], taken.home.dir);
      expect(approved.status, approved.out).toBe(0);
      pastThisSecond();
      const own = "# Requirements\n\nFR1 refunds, whole amounts only.\n";
      const row = changeTurnedDown(taken, own);
      keepsText(row, own);
      pushesUnit(row);
      return row;
    }],
    // The turn-down line says that the copy pushed was not the lead's text and no more: in these two the text turned down is gone.
    ["the builder dropped the change turned down and made another small edit", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      next(row.alice);
      expect(readFileSync(row.copy, "utf-8")).toBe(ORIGINAL);
      writes(row, ORIGINAL.replace("FR1 refunds.", "FR1 refunds within 14 days."));
      pushesUnit(row);
      return row;
    }],
    ["the part turned down is taken from the lead's text, and older text stands elsewhere in their copy", TWO_REWORDED, () => {
      const own = THREE_RULES.replace("FR1 refunds.", "FR1 refunds, partial amounts too.");
      const row = changeTurnedDown(withThreeRules(refundsTakenInClone()), own);
      keepsText(row, own);
      leadChangesInput(row, TWO_REWORDED);
      next(row.alice);
      writes(row, TWO_REWORDED.replace("FR3 monthly reports.", "FR3 reports."));
      pushesUnit(row);
      return row;
    }],
    // The line speaks of the push, so a new chat of the lead's still says it, and it is still true, once the two texts are the same.
    ["after the push the lead takes the builder's text after all and sends it for everyone as their own change", null, () => {
      const row = changeTurnedDown(refundsTakenInClone());
      keepsText(row, SENT);
      pushesUnit(row);
      pastThisSecond();
      leadChangesInput(row, SENT);
      expect(readFileSync(homeCopyOf(row.home), "utf-8")).toBe(readFileSync(row.copy, "utf-8"));
      return row;
    }],
    ["the lead's change is missing", STORE_CREDIT, () => {
      const row = keptWithChangeBeside();
      pushesUnit(row);
      return row;
    }],
    ["the lead's change is missing, and the lead changes that input once more after the push", STORE_CREDIT, () => {
      const row = keptWithChangeBeside();
      pushesUnit(row);
      pastThisSecond();
      leadChangesInput(row, RECEIPTS);
      return row;
    }],
    ["two changes: the first is missing, the second had not arrived", STORE_CREDIT, () => {
      const row = keptWithChangeBeside();
      leadChangesInput(row, RECEIPTS);
      pushesUnit(row);
      return row;
    }],
    ["the lead's change is missing, and the lead takes it back after the push", STORE_CREDIT, () => {
      const row = keptWithChangeBeside();
      pushesUnit(row);
      pastThisSecond();
      leadChangesInput(row, ORIGINAL);
      return row;
    }],
    ["an old text of the lead's still lies beside a copy that took a later one: the later is missing", RECEIPTS, () => {
      const row = keptWithChangeBeside();
      writes(row, STORE_CREDIT);
      leadChangesInput(row, RECEIPTS);
      next(row.alice);
      expect(readFileSync(row.copy, "utf-8")).toBe(RECEIPTS);
      expect(readFileSync(besideOf(row.copy), "utf-8")).toBe(STORE_CREDIT);
      writes(row, `${STORE_CREDIT}${PARTIAL}`);
      pushesUnit(row);
      return row;
    }],
    ["the builder's clock is an hour behind, and the lead's change is missing", STORE_CREDIT, () => {
      const row = keptWithChangeBeside();
      pushesByClock(row, -1);
      return row;
    }],
    ["pushed from a second computer, which has the lead's text beside theirs from the branch", STORE_CREDIT, () => {
      const row = atSecondComputer(keptWithChangeBeside());
      pushesUnit(row);
      return row;
    }],
  ];
  for (const [name, over, build] of rows) {
    test(`${name}: ${over === null ? "the turn-down line alone" : "both lines, and the record names the lead's text"}`, () => {
      const row = build();
      expect(leadReads(row)).toEqual(over === null ? [TURNED_DOWN_LINE] : [TURNED_DOWN_LINE, MADE_BEFORE_LINE]);
      const result = recordAt(row.home, "refunds")?.json.result as { kept_edits?: string[]; kept_over?: Record<string, string> };
      expect(result.kept_edits).toEqual([REQUIREMENTS]);
      expect(result.kept_over).toEqual(over === null ? undefined : { [REQUIREMENTS]: textFingerprint(over) });
    });
  }

  test("where the record names something that is no fingerprint, the lead reads the turn-down line alone", () => {
    const row = keptWithChangeBeside();
    pushesUnit(row);
    recordMadeAgain(row, (json) => { json.result.kept_over = { [REQUIREMENTS]: "yes" }; });
    expect(leadReads(row)).toEqual([TURNED_DOWN_LINE]);
  });

  test("in one chat the lead reads each line once, also after their next step in it", () => {
    const row = keptWithChangeBeside();
    pushesUnit(row);
    const chat = personsChat(LEAD_CHAT);
    const look = () => notices(next(row.home.dir, chat)).filter((line) => [TURNED_DOWN_LINE, MADE_BEFORE_LINE].includes(line));
    expect(look()).toEqual([TURNED_DOWN_LINE, MADE_BEFORE_LINE]);
    expect(look()).toEqual([]);
    pastThisSecond();
    leadChangesInput(row, RECEIPTS);
    expect(look()).toEqual([]);
    expect(look()).toEqual([]);
  });

  // Only a file whose change was turned down is named: with none, the list says already that a newer text was put beside.
  test("with no turn-down the record names no text, and the lead reads the line as before", () => {
    const taken = refundsTakenInClone();
    const row = { ...taken, copy: join(taken.record, ...REQUIREMENTS.split("/")) };
    writeFileSync(row.copy, `${ORIGINAL}${PARTIAL}`);
    leadChangesInput(row, STORE_CREDIT);
    next(row.alice);
    pushesUnit(row);
    expect(leadReads(row)).toEqual([MADE_BEFORE_LINE]);
    const result = recordAt(row.home, "refunds")?.json.result as { kept_edits?: string[]; kept_over?: unknown };
    expect(result.kept_edits).toEqual([REQUIREMENTS]);
    expect(result.kept_over).toBeUndefined();
  });
});
