// covers: subcommand:aidlc-unit:propose, subcommand:aidlc-unit:amend, function:buildClaimNotes
//
// A builder sends the text their build took last while they keep it over a newer one of the lead's: it holds no change of
// their own, so it is sent as a change to that newer one. The lead is asked as about any change and reads that it is an
// earlier text; approved, what the newer one changed goes and nothing else does; turned down, the builder's copy stays.
// How a copy comes to be kept is in t-unit-lead-change-reply.test.ts; a change of the team's own is in
// t-unit-shared-input-change.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { textFingerprint } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  fetchRecords,
  git,
  HOME_RECORD,
  makeHome,
  next,
  personsChat,
  planFrom,
  type PlanHome,
  planRefOf,
  planWordAt,
  recordAt,
  refundsTakenInClone,
  run,
  sharePlan,
  takeIn,
  UNIT,
} from "../harness/team-build.ts";
import {
  besideOf,
  COMPARE,
  compareOlder,
  compareQuestion,
  homeCopyOf,
  type KeptText,
  leadChangesInput,
  leadReads,
  leadSays,
  leadsOwnChange,
  MONTHLY,
  namedChat,
  notices,
  OWN_RULES,
  pushesUnit,
  REQUIREMENTS,
  says,
  sendsChange,
  sentWithoutItsVersion,
  stepAfter,
  type Taken,
  THREE_RULES,
  TURNED_DOWN_LINE,
  withOwnChange,
  withThreeRules,
} from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const CHAT = "alice-chat";
// The text a Unit is taken with, and one the lead makes of it.
const TAKEN_WITH = "# Requirements\n\nFR1 refunds.\n";
const RECEIPTS = "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n";
// The lead's next change on top of MONTHLY, and that change without MONTHLY's.
const BY_MAIL = MONTHLY.replace("FR2 receipts.", "FR2 receipts by mail.");
const BY_MAIL_ALONE = THREE_RULES.replace("FR2 receipts.", "FR2 receipts by mail.");
const IN_A_WEEK = (text: string) => text.replace("FR1 refunds.", "FR1 refunds within a week.");
const WITH_ALERTS = (text: string) => text.replace("FR1 refunds.", "FR4 alerts.\n\nFR1 refunds.");
const PARTIAL = (text: string) => text.replace("FR1 refunds.", "FR1 refunds, partial amounts too.");

const WORDS = "put the old line on the reports back";
const PROPOSED_AT = (unit: string) => `aidlc/spaces/default/intents/${HOME_RECORD}/.aidlc-engine/proposed/${unit}/${REQUIREMENTS}`;
const EARLIER_TEXT = "It is an earlier text of the requirements, chosen over a newer one: it takes back what the newer one changed.";
const EARLIER_TEXT_NOT_HERE = "Their version is an earlier text of the requirements, chosen over a newer one: it takes back what the newer one changed.";
const AN_EARLIER_COPY = "version was made on an earlier copy of the requirements. Approving puts their change onto the requirements as it is " +
  "here now and keeps every change approved since.";
const NOTHING_TO_SEND = "The requirements is as the lead approved it, so there is no change to send.";
// What a send says, and what it says after that of the text her build took last, kept over a newer one.
const ON_THE_RECORD = "Your change to the requirements is on refunds's record in checkout-api. AI-DLC sends no notice of it. " +
  "I'm carrying on with your version here until the lead decides.";
const STAYS_AFTER_A_NO = " If the lead turns it down, your copy stays as it is.";
const LEAD_APPROVED = "The lead approved your change to the requirements.";
const STAYS = "Your copy still has the text that was turned down, and I'm carrying on with it.";
const changedFor = (units: string) => `The requirements are changed here and on the plan, for ${units}.`;
const usesNew = (unit: string) => `lead changed the requirements in the plan; ${unit} uses the new version from here.`;

const read = (path: string) => readFileSync(path, "utf-8");
const inLf = (path: string) => read(path).replaceAll("\r\n", "\n");
const said = (step: Record<string, unknown>) => notices(step).join(" ");
const planHolds = (home: PlanHome) => `${git(Object.values(home.hosts)[0], ["show", `${planRefOf(home.id8)}:inputs/${REQUIREMENTS}`])}\n`;

// The lead's question about the text, with the sentence that it is an earlier one or without it.
const asksOf = (who: string, unit: string, earlier: string | null = EARLIER_TEXT, at: string | null = PROPOSED_AT(unit)) =>
  `${who} proposes a change to the requirements for ${unit} ("${WORDS}").${at === null ? "" : ` Their version is at ${at}.`} ` +
  `${earlier === null ? "" : `${earlier} `}Approve it for every Unit that uses it, or turn it down?`;

// alice's copy after the question whether to compare: her own change taken out again, so that it is the text her build
// took last, kept over the lead's newer one.
function kept(newer = MONTHLY, older = THREE_RULES, taken: Taken = withThreeRules(refundsTakenInClone())): KeptText {
  const copy = join(taken.record, ...REQUIREMENTS.split("/"));
  writeFileSync(copy, PARTIAL(older));
  expect(next(taken.alice).ask_type).toBe("unit-propose");
  leadChangesInput(taken, newer);
  expect(stepAfter(taken.alice, CHAT).ask_type).toBe(COMPARE);
  says(taken.alice, CHAT, "take my change out again, and leave the rest as it was");
  writeFileSync(copy, older);
  next(taken.alice, namedChat(CHAT));
  expect(read(copy)).toBe(older);
  return { ...taken, copy };
}
const keptFromTheTake = () => kept(RECEIPTS, TAKEN_WITH, refundsTakenInClone());

const proposes = (dir: string) => run(UNIT, ["propose", "--input", "requirements.md", "--person-words", WORDS], dir);
function sends({ alice, home }: Taken, dir = alice): Record<string, unknown> {
  const sent = proposes(dir);
  expect(sent.status, sent.out).toBe(0);
  fetchRecords(home.dir);
  return sent.json ?? {};
}
const waiting = ({ home }: { home: PlanHome }, unit = "refunds") =>
  (recordAt(home, unit)?.json.proposals ?? []) as Array<{ words: string; taken?: string }>;

function leadAsked({ home }: { home: PlanHome & { dir: string } }): { question: unknown; note: string; revision: string } {
  const step = next(home.dir);
  expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBe("unit-amend");
  return { question: step.question, note: String(step.board_note ?? ""), revision: /--proposal (\S+)/.exec(String(step.amend_command))?.[1] ?? "" };
}
const answers = (home: PlanHome, pick: "approve" | "reject", words: string, revision?: string, unit = "refunds") =>
  run(UNIT, ["amend", unit, "--input", REQUIREMENTS, "--answer", pick, ...(revision === undefined ? [] : ["--proposal", revision]), "--person-words", words], home.dir);
function approved({ home, alice }: Taken, revision?: string): string {
  const yes = answers(home, "approve", "yes, as it was", revision);
  expect(yes.status, yes.out).toBe(0);
  fetchRecords(alice);
  return String(yes.json?.notice);
}

// bob builds checkout-ui from the same plan, in a space of his own.
function bobBuilds({ home }: Taken): { bob: string; bobCopy: string } {
  const bob = cloneOf(home.remote, "bob");
  expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
  const intents = join(bob, "aidlc", "spaces", "web", "intents");
  const record = readdirSync(intents).find((name) => name.endsWith("-checkout-ui")) ?? "";
  return { bob, bobCopy: join(intents, record, ...REQUIREMENTS.split("/")) };
}

describe("the older text sent", () => {
  // Each builds the row beside bob, who builds from the same plan: his copy has the newer text when hers is sent.
  for (const [which, taken, older, newer] of [
    ["the text her Unit was taken with", () => refundsTakenInClone(), TAKEN_WITH, RECEIPTS],
    ["a later text of the lead's", () => withThreeRules(refundsTakenInClone()), THREE_RULES, MONTHLY],
  ] as Array<[string, () => Taken, string, string]>) {
    test(`${which}: sent, the lead reads that it is an earlier one; approved, it is the text of every Unit again, nothing is kept, and after her push the lead reads nothing of her copy`, () => {
      const from = taken();
      const { bob, bobCopy } = bobBuilds(from);
      const row = kept(newer, older, from);
      fetchRecords(bob);
      next(bob);
      expect(read(bobCopy)).toBe(newer);
      expect(sends(row)).toEqual({ proposed: true, notice: ON_THE_RECORD + STAYS_AFTER_A_NO });
      expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(newer)]);
      const ask = leadAsked(row);
      expect(ask.question).toBe(asksOf("alice", "refunds"));
      expect(ask.note).not.toContain(AN_EARLIER_COPY);
      expect(approved(row)).toBe(changedFor("refunds and checkout-ui"));
      expect(planHolds(row.home)).toBe(older);
      expect(read(homeCopyOf(row.home))).toBe(older);
      expect(notices(stepAfter(row.alice, "alice-later"))).toContain(LEAD_APPROVED);
      expect(read(row.copy)).toBe(older);
      fetchRecords(bob);
      expect(notices(next(bob))).toContain(usesNew("checkout-ui"));
      expect(read(bobCopy)).toBe(older);
      // Kept over nothing any more: each next change of the lead's goes in by itself, the one back to that text too.
      for (const [chat, text] of [["alice-next", newer], ["alice-last", older]] as const) {
        leadChangesInput(row, text);
        expect(notices(stepAfter(row.alice, chat))).toContain(usesNew("refunds"));
        expect(read(row.copy)).toBe(text);
      }
      pushesUnit(row);
      expect(leadReads(row)).toEqual([]);
      expect([planHolds(row.home), read(homeCopyOf(row.home)), read(row.copy), read(bobCopy)]).toEqual([older, older, older, older]);
    });
  }

  for (const [which, build, older] of [
    ["the text her Unit was taken with", () => keptFromTheTake(), TAKEN_WITH],
    ["a later text of the lead's", () => kept(), THREE_RULES],
  ] as Array<[string, () => KeptText, string]>) {
    test(`${which}, turned down: her copy stays as she kept it, and after her push the lead reads that they had said no`, () => {
      const row = build();
      expect(sends(row).proposed).toBe(true);
      const no = answers(row.home, "reject", "keep the new one");
      expect(no.status, no.out).toBe(0);
      fetchRecords(row.alice);
      expect(said(stepAfter(row.alice, CHAT))).toContain(`The lead turned down your change to the requirements: "keep the new one". ${STAYS}`);
      expect(read(row.copy)).toBe(older);
      expect((JSON.parse(read(join(row.record, ".aidlc-engine", "inputs-taken.json"))) as { kept: string[] }).kept).toEqual([REQUIREMENTS]);
      pushesUnit(row);
      expect(leadReads(row)).toEqual([TURNED_DOWN_LINE]);
    });
  }

  test("written with CRLF: the same text, sent and approved as one with LF is", () => {
    const row = kept();
    writeFileSync(row.copy, THREE_RULES.replaceAll("\n", "\r\n"));
    sends(row);
    expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(MONTHLY)]);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds"));
    approved(row);
    expect(inLf(homeCopyOf(row.home))).toBe(THREE_RULES);
  });

  test("the board's offer in a later chat says it too, also where their version is not written to a file here", () => {
    const row = kept();
    sends(row);
    leadAsked(row);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, row.home.dir);
    const offered = (session: string) => {
      const step = next(row.home.dir, personsChat(session));
      expect(step.ask_type).not.toBe("unit-amend");
      return (step.offers as Array<{ question: string }>).map((offer) => offer.question);
    };
    expect(offered("lead-later")).toContain(asksOf("alice", "refunds"));
    rmSync(join(row.home.dir, ...PROPOSED_AT("refunds").split("/")));
    expect(offered("lead-last")).toContain(asksOf("alice", "refunds", EARLIER_TEXT_NOT_HERE, null));
  });

  test("sent again after the no and a further change of the lead's: asked about anew, and an answer to the first is no answer to it", () => {
    const row = kept();
    sends(row);
    const first = leadAsked(row);
    expect(answers(row.home, "reject", "keep the new one", first.revision).status).toBe(0);
    fetchRecords(row.alice);
    stepAfter(row.alice, CHAT);
    leadChangesInput(row, BY_MAIL);
    expect(stepAfter(row.alice, CHAT).ask_type).toBe(COMPARE);
    stepAfter(row.alice, CHAT, "2");
    sends(row);
    expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(BY_MAIL)]);
    const stale = answers(row.home, "approve", "yes", first.revision);
    expect(stale.status, stale.out).not.toBe(0);
    expect(stale.out).toContain("Nothing was decided");
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds"));
  });
});

describe("only what the newer text changed is taken back", () => {
  for (const asked of ["before", "after"] as const) {
    test(`the lead changes the file again while it waits, asked ${asked} that: the later change stays, and she is asked about the text there is then`, () => {
      const row = kept();
      sends(row);
      const early = asked === "before" ? leadAsked(row) : null;
      leadChangesInput(row, BY_MAIL);
      const ask = early ?? leadAsked(row);
      expect(ask.question).toBe(asksOf("alice", "refunds"));
      if (asked === "after") expect(ask.note).toContain(`alice's ${AN_EARLIER_COPY}`);
      expect(approved(row, ask.revision)).toBe(changedFor("refunds"));
      expect(planHolds(row.home)).toBe(BY_MAIL_ALONE);
      expect(read(homeCopyOf(row.home))).toBe(BY_MAIL_ALONE);
      const step = stepAfter(row.alice, "alice-later");
      expect(notices(step)).toContain(LEAD_APPROVED);
      expect(step.question).toBe(compareOlder("FR2 receipts by mail."));
      expect(read(row.copy)).toBe(THREE_RULES);
    });
  }

  test("the text her Unit was taken with, and the lead adds a line before they approve it: the line stays, and she is asked about it alone", () => {
    const row = keptFromTheTake();
    sends(row);
    leadChangesInput(row, WITH_ALERTS(RECEIPTS));
    expect(approved(row)).toBe(changedFor("refunds"));
    expect(planHolds(row.home)).toBe(WITH_ALERTS(TAKEN_WITH));
    const step = stepAfter(row.alice, "alice-later");
    expect(notices(step)).toContain(LEAD_APPROVED);
    expect(step.question).toBe(compareOlder("FR4 alerts."));
    expect(read(row.copy)).toBe(TAKEN_WITH);
  });

  test("the lead changes the same line again: it does not fit, nothing is changed, and it waits", () => {
    const row = kept();
    sends(row);
    const weekly = THREE_RULES.replace("FR3 reports.", "FR3 weekly reports.");
    leadChangesInput(row, weekly);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds"));
    const yes = answers(row.home, "approve", "yes, as it was");
    expect(yes.status, yes.out).not.toBe(0);
    expect(yes.out).toContain("it does not fit onto the requirements as it stands here now, so nothing was changed. Show the lead both:");
    expect(planHolds(row.home)).toBe(weekly);
    expect(planWordAt(row.home, "refunds")?.answers).toBeUndefined();
  });

  test("the lead's copy has an edit that is not on the plan yet: it stays", () => {
    const row = kept();
    sends(row);
    writeFileSync(homeCopyOf(row.home), IN_A_WEEK(MONTHLY));
    approved(row);
    expect(read(homeCopyOf(row.home))).toBe(IN_A_WEEK(THREE_RULES));
    expect(planHolds(row.home)).toBe(IN_A_WEEK(THREE_RULES));
  });

  test("another team's change the lead approved meanwhile stays", () => {
    const taken = withThreeRules(refundsTakenInClone());
    const { bob, bobCopy } = bobBuilds(taken);
    const row = kept(MONTHLY, THREE_RULES, taken);
    sends(row);
    fetchRecords(bob);
    next(bob);
    expect(read(bobCopy)).toBe(MONTHLY);
    writeFileSync(bobCopy, MONTHLY.replace("# Requirements\n", "# Requirements for shops\n"));
    sends(row, bob);
    const first = answers(row.home, "approve", "yes, name the shops", undefined, "checkout-ui");
    expect(first.status, first.out).toBe(0);
    approved(row);
    expect(planHolds(row.home)).toBe(THREE_RULES.replace("# Requirements\n", "# Requirements for shops\n"));
  });

  // The question says what the text is; that nothing is left of it to approve is only found out by approving.
  test("the lead took the newer change out themselves and changed another line: said to be an earlier text, and the plan stays as it is", () => {
    const row = kept();
    sends(row);
    leadChangesInput(row, IN_A_WEEK(THREE_RULES));
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds"));
    approved(row);
    expect(planHolds(row.home)).toBe(IN_A_WEEK(THREE_RULES));
  });

  test("the lead went back to that text themselves: it is the text as it is now, and not said to be an earlier one", () => {
    const row = kept();
    sends(row);
    leadChangesInput(row, THREE_RULES);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds", null));
    // Said of an approval that changes nothing as of any other.
    expect(approved(row)).toBe(changedFor("refunds"));
    expect(planHolds(row.home)).toBe(THREE_RULES);
  });

  // While her change waits, no step of hers says that the lead changed the file again, and the file beside her copy
  // stays the one she was asked about. What she sends then names the lead's newest all the same.
  test("a limit: the lead changes the file again while it waits, she is not told and sends the kept text again; her record names that later text, the lead reads the same sentence, and approved it takes the later change back too", () => {
    const row = kept();
    sends(row);
    leadChangesInput(row, BY_MAIL);
    const step = stepAfter(row.alice, CHAT);
    expect(step.ask_type).not.toBe(COMPARE);
    expect(said(step)).not.toContain("changed the requirements");
    expect(read(besideOf(row.copy))).toBe(MONTHLY);
    sends(row);
    expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(BY_MAIL)]);
    const ask = leadAsked(row);
    expect(ask.question).toBe(asksOf("alice", "refunds"));
    expect(ask.note).not.toContain(AN_EARLIER_COPY);
    expect(approved(row)).toBe(changedFor("refunds"));
    expect(planHolds(row.home)).toBe(THREE_RULES);
    expect(read(homeCopyOf(row.home))).toBe(THREE_RULES);
  });
});

describe("what is a change to send, and to which text", () => {
  test("the text her build took last, kept over nothing: no change to send, and her earlier change still waits", () => {
    const taken = withThreeRules(refundsTakenInClone());
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, OWN_RULES);
    sendsChange(taken);
    writeFileSync(copy, THREE_RULES);
    expect(sends(taken)).toEqual({ proposed: false, notice: NOTHING_TO_SEND });
    expect(waiting(taken).map((entry) => entry.words)).toEqual(["partial amounts"]);
  });

  // The newer text has come to this computer and no step of hers has met it: she has kept nothing over it.
  test("the text her build took last, a newer one of the lead's not met yet: no change to send", () => {
    const taken = withThreeRules(refundsTakenInClone());
    leadChangesInput(taken, MONTHLY);
    expect(sends(taken)).toEqual({ proposed: false, notice: NOTHING_TO_SEND });
    expect(waiting(taken)).toEqual([]);
  });

  test("the lead's newest text, saved over the kept copy: no change to send", () => {
    const row = kept();
    writeFileSync(row.copy, MONTHLY);
    expect(sends(row)).toEqual({ proposed: false, notice: NOTHING_TO_SEND });
    expect(waiting(row)).toEqual([]);
  });

  test("the text of the take put back by hand after a later one went in: a change to that later one", () => {
    const taken = withThreeRules(refundsTakenInClone());
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), TAKEN_WITH);
    expect(sends(taken)).toEqual({ proposed: true, notice: ON_THE_RECORD });
    expect(waiting(taken).map((entry) => entry.taken)).toEqual([textFingerprint(THREE_RULES)]);
    expect(leadAsked(taken).question).toBe(asksOf("alice", "refunds"));
    approved(taken);
    expect(planHolds(taken.home)).toBe(TAKEN_WITH);
  });

  test("a change of her own kept over the newer text: put onto it as before, and not said to be an earlier text", () => {
    const row = withOwnChange(refundsTakenInClone());
    leadChangesInput(row, MONTHLY);
    expect(stepAfter(row.alice, CHAT).ask_type).toBe(COMPARE);
    stepAfter(row.alice, CHAT, "2");
    expect(sends(row)).toEqual({ proposed: true, notice: ON_THE_RECORD });
    expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(THREE_RULES)]);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds", null));
    approved(row);
    expect(planHolds(row.home)).toBe(PARTIAL(MONTHLY));
  });

  test("a change that names no version, as an older AI-DLC sends it: not said to be an earlier text", () => {
    const row = kept();
    sends(row);
    sentWithoutItsVersion(row);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds", null));
  });

  // That computer has no note of what the build took later, so the text is a change to the one of the take there.
  test("sent from her second computer, where the lead took out again what that text changed: approved, it comes back beside the later change", () => {
    const taken = refundsTakenInClone();
    const shops = TAKEN_WITH.replace("# Requirements\n", "# Requirements for shops\n");
    leadChangesInput(taken, shops);
    next(taken.alice);
    const row = kept(IN_A_WEEK(TAKEN_WITH), shops, taken);
    git(row.alice, ["add", "-A", "aidlc"]);
    git(row.alice, ["commit", "-q", "-m", "refunds build"]);
    git(row.alice, ["push", "-q", "origin", "HEAD:main"]);
    const laptop = cloneOf(row.home.remote, "alice");
    for (const [name, host] of Object.entries(row.hosts)) cloneCode(host, laptop, name, "alice");
    expect(takeIn("payments", ["refunds", ...planFrom(row.home)], laptop).json).toMatchObject({ resumed: true });
    fetchRecords(laptop);
    expect(read(join(laptop, relative(row.alice, row.copy)))).toBe(shops);
    sends(row, laptop);
    expect(waiting(row).map((entry) => entry.taken)).toEqual([textFingerprint(TAKEN_WITH)]);
    expect(leadAsked(row).question).toBe(asksOf("alice", "refunds", null));
    approved(row);
    expect(planHolds(row.home)).toBe(IN_A_WEEK(shops));
  });
});

// The lead builds alone in a project of one repository when bob takes checkout-ui, so his copy is the lead's own record
// and no text of a plan. The lead then changes the requirements and is told that the plan is not shared yet; they share
// it, send the change, and bob brings their main in. `own` is what he has in his copy meanwhile.
describe("a Unit taken from solo work, the file changed before the plan was shared", () => {
  function takenFromSoloWork(own: string): { home: PlanHome & { dir: string }; bob: string; copy: string } {
    const alone = makeHome({ repos: {} });
    const pushesMain = (message: string) => {
      git(alone.dir, ["add", "-A"]);
      git(alone.dir, ["commit", "-q", "-m", message]);
      git(alone.dir, ["push", "-q", "origin", "main"]);
    };
    appendAuditEntry("UNIT_STARTED", { Stage: "functional-design", Unit: "refunds", "Run floor": "0" }, alone.dir);
    pushesMain("solo work under way");
    const bob = cloneOf(alone.remote, "bob");
    const took = run(UNIT, ["take", "checkout-ui", "--home", HOME_RECORD], bob);
    expect(took.status, took.out).toBe(0);
    const copy = join(bob, "aidlc", "spaces", "default", "intents", String(took.json?.record), ...REQUIREMENTS.split("/"));
    writeFileSync(copy, own);
    if (own !== TAKEN_WITH) expect(next(bob).ask_type).toBe("unit-propose");
    next(alone.dir);
    writeFileSync(homeCopyOf(alone), RECEIPTS);
    const leadSends = () => {
      leadSays(alone.dir, "send the new requirements");
      return leadsOwnChange(alone.dir, "requirements.md", "send the new requirements");
    };
    const unshared = leadSends();
    expect(unshared.status, unshared.out).toBe(1);
    expect(unshared.out).toContain("is not shared yet, so your change to the requirements is not written.");
    const home = sharePlan(alone);
    const sent = leadSends();
    expect(sent.status, sent.out).toBe(0);
    pushesMain("the plan, shared");
    git(bob, ["pull", "-q", "--no-rebase", "origin", "main"]);
    fetchRecords(bob);
    return { home, bob, copy };
  }

  function sendsAndIsApproved({ home, bob, copy }: ReturnType<typeof takenFromSoloWork>): void {
    const sent = proposes(bob);
    expect(sent.json?.proposed, sent.out).toBe(true);
    fetchRecords(home.dir);
    expect(waiting({ home }, "checkout-ui").map((entry) => entry.taken)).toEqual([textFingerprint(RECEIPTS)]);
    const ask = leadAsked({ home });
    expect(ask.question).toBe(asksOf("bob", "checkout-ui"));
    expect(ask.note).not.toContain(AN_EARLIER_COPY);
    const yes = answers(home, "approve", "yes, as it was", ask.revision, "checkout-ui");
    expect(yes.status, yes.out).toBe(0);
    expect(planHolds(home)).toBe(TAKEN_WITH);
    expect(read(homeCopyOf(home))).toBe(TAKEN_WITH);
    fetchRecords(bob);
    expect(notices(next(bob))).toContain(LEAD_APPROVED);
    expect(read(copy)).toBe(TAKEN_WITH);
  }

  test("asked whether to compare with the lead's new line; the text of the take kept and sent: the lead reads that it is an earlier one", () => {
    const row = takenFromSoloWork(PARTIAL(TAKEN_WITH));
    expect(stepAfter(row.bob, CHAT).question).toBe(compareQuestion(["FR2 receipts."], undefined, "checkout-ui"));
    says(row.bob, CHAT, "take my change out again, and leave the rest as it was");
    writeFileSync(row.copy, TAKEN_WITH);
    next(row.bob, namedChat(CHAT));
    expect(read(row.copy)).toBe(TAKEN_WITH);
    sendsAndIsApproved(row);
  });

  test("the newer text went in by itself, and he puts the one of the take back by hand and sends it: the same", () => {
    const row = takenFromSoloWork(TAKEN_WITH);
    expect(notices(next(row.bob))).toContain(usesNew("checkout-ui"));
    expect(read(row.copy)).toBe(RECEIPTS);
    writeFileSync(row.copy, TAKEN_WITH);
    sendsAndIsApproved(row);
  });

  test("the lead's line is in his copy already, beside a change of his own: not asked whether to compare", () => {
    const row = takenFromSoloWork(PARTIAL(RECEIPTS));
    const step = stepAfter(row.bob, CHAT);
    expect(step.ask_type, JSON.stringify(step).slice(0, 600)).not.toBe(COMPARE);
    expect(said(step)).not.toContain("changed the requirements");
    expect(read(row.copy)).toBe(PARTIAL(RECEIPTS));
  });
});
