// covers: subcommand:aidlc-unit:propose, subcommand:aidlc-unit:amend, audit:SHARED_INPUT_AMENDED, function:buildClaimNotes
//
// Changing a shared input. A team proposes a change to an input it was approved
// with; the owner of the shared plan answers once at the home, in their own
// words; an approved change reaches every team building with it as a fact on
// its claim, on every Guard Policy, and the stages that used it read as current,
// so nobody approves anything again. A Unit already done hears it with an offer
// of follow-up work and is never reopened; the lead hears it is not rebuilt, and
// says whether it goes back to its builder or is built here. The lead's own
// change, shown before it goes, is in t-unit-shared-input-lead-change.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { markPersonLinesHeard } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import {
  fetchRecords,
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  ENV,
  git,
  GIT_ENV,
  HOME_RECORD,
  hook,
  inSpace,
  makePlanHome,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  personsNext,
  type PlanHome,
  planWordAt,
  recordAt,
  refundsTaken,
  refundsTakenInClone,
  run,
  UNIT,
  UTILITY,
  takeIn,
  planFrom,
  planRefOf,
  recordHostOf,
  teamWorkspace,
  tempDir,
} from "../harness/team-build.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { addTeamRules } from "../harness/fixtures.ts";
import { REQUIREMENTS, notices, LEAD_CHAT, leadSays, leadsOwnChange, amendedRows, planText, receiptHere, homeCopyOf, STORE_CREDIT, amendmentsOf, fileOf, besideOf, compareCounted, compareQuestion, stepAfter } from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// Two Units in the repos the fixtures host, so two teams can each build one.
const TWO_BUILDS_PLAN = `# Unit dependencies

\`\`\`yaml
units:
  - name: refunds
    kind: service
    repos: [checkout-api, billing]
    depends_on: []
  - name: checkout-ui
    kind: ui
    repos: [checkout-api]
    depends_on: []
\`\`\`
`;

// `count` commits by `who` on the plan's tip at its own host, each holding the plan as it is, as a later change on
// the plan leaves an earlier change of an input in it.
function planCommitsOnTop(home: PlanHome, who: string, count: number): void {
  const host = Object.values(home.hosts)[0];
  const env = { ...GIT_ENV, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@example.test`, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@example.test` };
  let tip = git(host, ["rev-parse", planRefOf(home.id8)]);
  const tree = git(host, ["rev-parse", `${tip}^{tree}`]);
  for (let at = 1; at <= count; at++) {
    const made = spawnSync("git", ["commit-tree", tree, "-p", tip, "-m", `note ${at}`], { cwd: host, encoding: "utf-8", env });
    expect(made.status, made.stderr).toBe(0);
    tip = made.stdout.trim();
  }
  git(host, ["update-ref", planRefOf(home.id8), tip]);
}

describe("a change to a shared input", () => {
  function proposed() {
    const taken = refundsTakenInClone();
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe(
      "Your change to the requirements is on refunds's record in checkout-api. AI-DLC sends no notice of it. " +
        "I'm carrying on with your version here until the lead decides.",
    );
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    return taken;
  }

  describe("unit propose --input", () => {
    test("a shared file name needs a path before anything is sent", () => {
      const home = makePlanHome({ share: false });
      const record = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
      const first = "inception/requirements-analysis/traceability.json";
      const trace = "inception/units-generation/traceability.json";
      for (const path of [first, trace]) writeFileSync(join(record, path), "{}\n");
      const shared = run(UNIT, ["share", "--plan"], home.dir);
      expect(shared.status, shared.out).toBe(0);
      const alice = teamWorkspace(home.hosts, "alice");
      const took = takeIn("payments", ["refunds", ...planFrom(home)], alice);
      expect(took.status, took.out).toBe(0);

      const file = fileOf(home, '{"entries":[]}\n', "edited.json");
      const propose = (input: string) => run(UNIT, ["propose", "--input", input, "--file", file, "--person-words", "update the trace"], alice);
      const refused = propose("traceability.json");
      expect(refused.status, refused.out).not.toBe(0);
      const message = String(refused.json?.error ?? refused.out);
      expect(message).toContain(first);
      expect(message).toContain(trace);
      expect(recordAt(home, "refunds")?.json.proposals ?? []).toEqual([]);

      const sent = propose(trace);
      expect(sent.status, sent.out).toBe(0);
      expect(recordAt(home, "refunds")?.json.proposals).toEqual([expect.objectContaining({ input: trace })]);
    });

    test("an unapproved path inside the record is not a short name for an approved file", () => {
      const { home, alice, record } = refundsTakenInClone();
      const extra = join(record, "requirements.md");
      writeFileSync(extra, "Not an approved input.\n");
      const refused = run(UNIT, ["propose", "--input", extra, "--person-words", "change requirements"], alice);
      expect(refused.status).not.toBe(0);
      expect(String(refused.json?.error ?? refused.out)).toContain(REQUIREMENTS);
      expect(recordAt(home, "refunds")?.json.proposals ?? []).toEqual([]);
    });

    for (const kind of ["project-relative", "absolute"]) {
      test(`the ${kind} path selects the approved file`, () => {
        const { home, alice, record } = refundsTakenInClone();
        const file = join(record, REQUIREMENTS);
        writeFileSync(file, "# Requirements\n\nFR1 partial refunds.\n");
        const input = kind === "absolute" ? file : relative(alice, file);
        const sent = run(UNIT, ["propose", "--input", input, "--person-words", "partial refunds"], alice);
        expect(sent.status, sent.out).toBe(0);
        expect(recordAt(home, "refunds")?.json.proposals).toEqual([expect.objectContaining({ input: REQUIREMENTS })]);
      });
    }
  });

  // A live run (S4 12): the team's second change to the same input reached the
  // lead with the first change's text beside it, so the lead decided on words
  // that were not the change asked.
  test("a second change to the same input is asked about with its own text, never the first's", () => {
    const { home, alice, record } = proposed();
    // The first change is asked about, and the lead answers it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
    // A proposal's time is kept to the second, and a person's second change
    // comes seconds after the lead's answer: the test's own run is faster.
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency only"], alice).status).toBe(0);
    fetchRecords(home.dir);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 400)).toBe("unit-amend");
    expect(String(ask.question)).toContain('("one currency only")');
    const at = /Their version is at (\S+)\./.exec(String(ask.question))?.[1];
    expect(at, String(ask.question)).toBeString();
    expect(readFileSync(join(home.dir, at!), "utf-8")).toContain("in one currency only");
  });

  // The fork leg (P4): the team's change was approved and its copy took it; a
  // second edit of the same input was written over at the next look with no
  // word, and never offered to send.
  test("a second edit of an input whose first change was approved stays as the team left it, and is offered to send", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir).status).toBe(0);
    // Her look hears the answer, and her copy holds the approved text.
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const edit = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(copy, edit);
    const step = next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(edit);
    expect(step.ask_type, JSON.stringify(step).slice(0, 400)).toBe("unit-propose");
    expect(String(step.question)).toContain("You changed the requirements here.");
  });

  // The fork leg (the swapped round): a second approved change to the same
  // input was never said in the chat that had heard the first one's answer.
  test("a second change to the same input approved: its answer is heard in the chat that heard the first", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const chat = personsChat("alice-chat");
    const approved = "The lead approved your change to the requirements.";
    expect(notices(personsNext(alice, chat, "alice-chat"))).toContain(approved);
    expect(notices(personsNext(alice, chat, "alice-chat"))).not.toContain(approved);
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency only"], alice).status).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, one currency" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, one currency"], home.dir).status).toBe(0);
    fetchRecords(alice);
    expect(notices(personsNext(alice, chat, "alice-chat"))).toContain(approved);
    expect(notices(personsNext(alice, chat, "alice-chat"))).not.toContain(approved);
    // A new chat hears the past answers once, as before: one line for the same words.
    const later = personsChat("alice-later");
    expect(notices(personsNext(alice, later, "alice-later")).filter((line) => line === approved)).toHaveLength(1);
    expect(notices(personsNext(alice, later, "alice-later"))).not.toContain(approved);
  });

  // The same flag: after her change was answered she edited the input again
  // and did not send it; a later change of the lead's wrote over her edit.
  test("an unsent edit after her change was answered stays when the lead changes the input, with the new version beside it", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "not now, full refunds only" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const edit = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(copy, edit);
    // Another team's change to the same input, approved by the lead.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds.\nFR2 refunds by store credit.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "store credit"], bob).status).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, store credit" }, home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, store credit"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const step = next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(edit);
    expect(step.question).toBe(compareQuestion(["FR2 refunds by store credit."]));
  });

  // A live run: the lead approved a newer version of a shared input after the
  // team took its copy; approving the team's small change then wrote the
  // team's whole file over it, and the lead's newer text was gone.
  test("a change made on an older copy is put onto the lead's newer text, never over it", () => {
    const { home } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements, with staff refunds (u4) approved by the lead\n\nFR1 refunds.\n");
    next(home.dir);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements, with staff refunds (u4) approved by the lead\n\nFR1 refunds, partial amounts too.\n");
  });

  test("a change that does not fit onto the lead's newer text changes nothing and says so, with both to read", () => {
    const { home } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    next(home.dir);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).not.toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full amounts only.\n");
    expect(String(amended.json?.error ?? amended.out)).toContain("was made on an older copy of the requirements");
    expect(String(amended.json?.error ?? amended.out)).toContain(".aidlc-engine/proposed/refunds/");
    // The way on is named: the lead's own text of the two put together is approved as written.
    expect(String(amended.json?.error ?? amended.out)).toContain(`amend refunds --input ${REQUIREMENTS} --answer approve --file <`);
  });

  // A live run: the lead said to put the team's change onto the current text
  // themselves, and with no way to approve that, the agent closed the proposal
  // as turned down: the record said the lead turned down what they approved.
  test("the lead's own text of the two put together is approved as written: the team hears it approved, and every team gets it", () => {
    const { home, alice, record } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    next(home.dir);
    const merged = join(home.dir, "merged-requirements.md");
    writeFileSync(merged, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--file", merged,
      "--person-words", "apply it to the current requirements yourself"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const answer = planWordAt(home, "refunds") as { answers?: Array<{ answer?: string }>; amendments?: unknown[] };
    expect(answer.answers?.at(-1)?.answer).toBe("approved");
    expect(answer.amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
    // Her copy, still the text she proposed, takes the lead's answer.
    const taken = join(record, ...REQUIREMENTS.split("/"));
    expect(readFileSync(taken, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
  });

  // Two teams change the same input and the lead approves both: the second
  // change, made on the copy from before the first, was written over it whole,
  // and the first approved change was gone with no word.
  function firstChangeApproved() {
    const taken = refundsTakenInClone();
    const bob = cloneOf(taken.home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(taken.home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    const aliceCopy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(aliceCopy, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    expect(next(taken.home.dir).ask_type).toBe("unit-amend");
    const first = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], taken.home.dir);
    expect(first.status, first.out).toBe(0);
    const homeCopy = join(taken.home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    return { ...taken, bob, bobRecord, bobCopy: join(bobRecord, ...REQUIREMENTS.split("/")), aliceCopy, homeCopy };
  }

  // bob sends his copy and the lead's step asks about it: that step.
  function secondChangeSent(bob: string, home: PlanHome): Record<string, unknown> {
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "name the checkout"], bob);
    expect(sent.status, sent.out).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const ask = next(home.dir);
    expect(ask.ask_type).toBe("unit-amend");
    return ask;
  }

  const approveSecond = (home: PlanHome, extra: string[] = []) =>
    run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", ...extra, "--person-words", "yes, name the checkout"], home.dir);

  const BOTH = "# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n";

  test("a second team's change made on the copy from before another team's approved change goes onto it, never over it", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui.");
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
    // Each team's copy takes both changes, with the lines it hears.
    fetchRecords(t.bob);
    const bobHears = notices(next(t.bob));
    expect(bobHears).toContain("The lead approved your change to the requirements.");
    expect(bobHears).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe(BOTH);
    fetchRecords(t.alice);
    expect(notices(next(t.alice))).toContain("lead changed the requirements in the plan; refunds uses the new version from here.");
    expect(readFileSync(t.aliceCopy, "utf-8")).toBe(BOTH);
  });

  // An agent reading the builder's whole file can take approving it for undoing
  // the change approved before it; the note beside the question says it does not.
  test("the lead's step for a change made on an earlier copy tells the agent approving keeps what was approved since; the question is as it was", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    const ask = secondChangeSent(t.bob, t.home);
    expect(String(ask.board_note)).toContain(
      "bob's version was made on an earlier copy of the requirements. Approving puts their change onto the requirements as it is " +
        "here now and keeps every change approved since.",
    );
    expect(String(ask.question)).toStartWith('bob proposes a change to the requirements for checkout-ui ("name the checkout"). Their version is at ');
    expect(String(ask.question)).toEndWith("Approve it for every Unit that uses it, or turn it down?");
    expect(String(ask.board_note)).toContain("when they answer a builder's proposed change, run");
  });

  test("the board's offer of a change made on an earlier copy, after the lead spoke without answering, tells the agent the same", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, t.home.dir);
    const step = next(t.home.dir);
    expect(step.ask_type).not.toBe("unit-amend");
    expect((step.offers as Array<{ question: string }>).map((offer) => offer.question).join(" ")).toContain("bob proposes a change to the requirements");
    expect(String(step.board_note)).toContain(
      "bob's version was made on an earlier copy of the requirements. Approving puts their change onto the requirements as it is " +
        "here now and keeps every change approved since.",
    );
  });

  test("the lead's step for a change made on the text as it is now says nothing of an earlier copy", () => {
    const t = firstChangeApproved();
    fetchRecords(t.bob);
    next(t.bob);
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n");
    const ask = secondChangeSent(t.bob, t.home);
    expect(String(ask.board_note)).not.toContain("was made on an earlier copy");
  });

  test("a second team that heard of another team's approved change and kept its own copy: its change goes onto the approved one", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    fetchRecords(t.bob);
    expect(next(t.bob).question).toBe(compareQuestion(["FR1 refunds, partial amounts too."], undefined, "checkout-ui"));
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
    fetchRecords(t.bob);
    expect(notices(next(t.bob))).toContain("The lead approved your change to the requirements.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe(BOTH);
  });

  test("a team that took another team's approved change in and then changed that line: its change goes on as it wrote it", () => {
    const t = firstChangeApproved();
    fetchRecords(t.bob);
    expect(notices(next(t.bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(t.bobCopy, theirs);
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(theirs);
    expect(planText(t.home)).toBe(theirs.trim());
  });

  // Its build hears the approval only at its next look, so it still names the
  // copy from before its first change: that first change, sent back to it as
  // approved, is the copy its follow-up was made on.
  function ownFollowUpApproved(theirs: string) {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const first = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(first.status, first.out).toBe(0);
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), theirs);
    // A proposal's time is kept to the second: the follow-up comes a second after the first.
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "the follow-up"], alice);
    expect(sent.status, sent.out).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, the follow-up"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    expect(readFileSync(homeCopy, "utf-8")).toBe(theirs);
    expect(planText(home)).toBe(theirs.trim());
  }

  test("a team's follow-up on its own approved change, sent before its build heard the approval, goes on as it wrote it", () => {
    ownFollowUpApproved("# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
  });

  test("a team's follow-up that takes back part of its own approved change, sent before its build heard the approval, goes on as it wrote it", () => {
    ownFollowUpApproved("# Requirements for the checkout\n\nFR1 refunds.\n");
  });

  test("a second team's change that does not fit onto another team's approved change changes nothing, and the lead's own text of the two is approved as written", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    secondChangeSent(t.bob, t.home);
    const refused = approveSecond(t.home);
    expect(refused.status, refused.out).not.toBe(0);
    const said = String(refused.json?.error ?? refused.out);
    expect(said).toContain("bob's change was made on an older copy of the requirements, and it does not fit onto the requirements as it stands here now, so nothing was changed.");
    expect(said).toContain(".aidlc-engine/proposed/checkout-ui/");
    expect(said).toContain(`amend checkout-ui --input ${REQUIREMENTS} --answer approve --file <`);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(planText(t.home)).toBe("# Requirements\n\nFR1 refunds, partial amounts too.");
    const merged = join(t.home.dir, "merged-requirements.md");
    writeFileSync(merged, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const amended = approveSecond(t.home, ["--file", merged]);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    expect(planText(t.home)).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.");
  });

  test("a change made on the copy from before the lead's own approved change, sent to that team, goes onto it", () => {
    const { home } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobCopy = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    expect(notices(leadChangesRequirements(home, "partial amounts too"))).toContain(
      "The requirements you changed are on the plan now, for refunds and checkout-ui.",
    );
    writeFileSync(bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(bob, home);
    const amended = approveSecond(home);
    expect(amended.status, amended.out).toBe(0);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    expect(readFileSync(homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(home)).toBe(BOTH.trim());
  });

  // bob's proposal sent, then his record made again by plain git with `change` applied to its proposal, as a record
  // anyone who can push to it may hold; the lead's step then asks about it.
  function secondChangeOnRecordAs(t: ReturnType<typeof firstChangeApproved>, change: (proposal: Record<string, unknown>) => void): void {
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "name the checkout"], t.bob);
    expect(sent.status, sent.out).toBe(0);
    const host = recordHostOf(t.home, "checkout-ui");
    const ref = `refs/aidlc/claims/${t.home.id8}/checkout-ui`;
    const scratch = tempDir("record-again");
    git(scratch, ["init", "-q"]);
    git(scratch, ["config", "user.name", "bob"]);
    git(scratch, ["config", "user.email", "bob@example.test"]);
    git(scratch, ["fetch", "-q", host, `${ref}:refs/tip`]);
    git(scratch, ["read-tree", "refs/tip"]);
    const json = JSON.parse(git(scratch, ["show", "refs/tip:unit.json"])) as { proposals: Array<Record<string, unknown>> };
    for (const proposal of json.proposals) change(proposal);
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: scratch, input: `${JSON.stringify(json, null, 2)}\n`, encoding: "utf-8" });
    git(scratch, ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},unit.json`]);
    git(scratch, ["push", "-q", host, `${git(scratch, ["commit-tree", git(scratch, ["write-tree"]), "-p", "refs/tip", "-m", "made again"])}:${ref}`]);
    expect(recordAt(t.home, "checkout-ui")?.json.proposals).toEqual(json.proposals);
    git(t.home.dir, ["fetch", "-q", "origin"]);
    expect(next(t.home.dir).ask_type).toBe("unit-amend");
  }

  // An AI-DLC before the copy went on a proposal writes none: its change is put
  // onto the approved text from the copy its take read.
  test("a change from a build that does not say which copy it was made on goes onto the approved text from the copy its take read", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeOnRecordAs(t, (proposal) => {
      delete proposal.taken;
    });
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
  });

  test("a change naming a copy the plan never held goes onto the approved text from the copy its take read", () => {
    for (const named of [`sha256:${"0".repeat(64)}`, "the copy from before"]) {
      const t = firstChangeApproved();
      writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
      secondChangeOnRecordAs(t, (proposal) => {
        proposal.taken = named;
      });
      const amended = approveSecond(t.home);
      expect(amended.status, amended.out).toBe(0);
      expect(readFileSync(t.homeCopy, "utf-8"), named).toBe(BOTH);
    }
  });

  // Windows: a copy whose line endings a checkout turned to CRLF is the same text.
  test("the lead's own copy written with CRLF keeps its line endings when a second team's change goes onto it", () => {
    const t = firstChangeApproved();
    writeFileSync(t.homeCopy, readFileSync(t.homeCopy, "utf-8").replace(/\n/g, "\r\n"));
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH.replace(/\n/g, "\r\n"));
    expect(planText(t.home)).toBe(BOTH.trim());
  });

  test("a second team's copy written with CRLF goes onto the approved text as one with LF does", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\r\n\r\nFR1 refunds.\r\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
  });

  test("the question and deferred offer cannot decide a replacement proposal", () => {
    const { home, alice, record } = proposed();
    const ask = next(home.dir);
    expect(ask.ask_type).toBe("unit-amend");
    const revision = (command: unknown) => /--proposal (\S+)/.exec(String(command))?.[1];
    const shown = revision(ask.amend_command);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "not now" }, home.dir);
    const board = next(home.dir);
    const choices = (board.offers as Array<{ choices: Array<{ label: string; command?: string }> }>).flatMap((offer) => offer.choices);
    const reject = revision(choices.find((choice) => choice.label === "Turn it down")?.command);
    const before = planText(home);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const replacement = "# Requirements\n\nFR1 refunds only in one currency.\n";
    writeFileSync(copy, replacement);
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "refunds need partial amounts"], alice).status).toBe(0);
    const answer = (pick: string, token?: string) => run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", pick,
      ...(token ? ["--proposal", token] : []), "--person-words", pick], home.dir);
    const stale = answer("approve", shown);
    expect(stale.status, stale.out).not.toBe(0);
    expect(stale.out).toContain("Nothing was decided");
    expect(shown).toBeString();
    expect(reject).toBe(shown);
    expect(answer("reject", reject).out).toContain("Nothing was decided");
    expect(planText(home)).toBe(before);
    expect(planWordAt(home, "refunds")?.answers).toBeUndefined();
    fetchRecords(home.dir);
    const current = revision(next(home.dir).amend_command);
    expect(current).toBeString();
    expect(current).not.toBe(shown);
    expect(answer("approve", current).status).toBe(0);
    expect(planText(home)).toBe(replacement.trim());
  });

  test("the owner is asked once at the home, and their approval reaches every team building with it", () => {
    const { home, alice } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-amend");
    const proposedAt = `aidlc/spaces/default/intents/${HOME_RECORD}/.aidlc-engine/proposed/refunds/${REQUIREMENTS}`;
    expect(ask.question).toBe(
      `alice proposes a change to the requirements for refunds ("refunds need partial amounts"). Their version is at ${proposedAt}. ` +
        "Approve it for every Unit that uses it, or turn it down?",
    );
    expect(readFileSync(join(home.dir, ...proposedAt.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(String(ask.amend_command)).toContain(`amend refunds --input ${REQUIREMENTS} --answer <approve|reject>`);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe(
      "The requirements are changed here and on the plan, for refunds and checkout-ui.",
    );
    expect(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")), "utf-8"))
      .toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    // bob's build takes the new copy and hears it once; nothing is asked of him.
    fetchRecords(bob);
    const step = next(bob);
    expect(notices(step)).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(step.kind).toBe("run-stage");
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(notices(next(bob))).not.toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    // The team that proposed it hears the answer.
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
  });

  test("an approved change names who put it on the plan, by the name git gives that change, with later changes on top", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    git(home.dir, ["config", "--local", "user.name", "morgan"]);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    planCommitsOnTop(home, "sam", 1);
    fetchRecords(bob);
    const said = notices(next(bob));
    expect(said).toContain("morgan changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(said.join(" ")).not.toContain("sam changed");
  });

  test("a change made more than 50 plan changes ago names nobody", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    planCommitsOnTop(home, "sam", 50);
    fetchRecords(bob);
    const said = notices(next(bob));
    expect(said).toContain("The requirements changed in the plan; checkout-ui uses the new version from here.");
    expect(said.join(" ")).not.toContain("sam changed");
  });

  for (const [what, text, question] of [
    ["the new line", "# Requirements\n\nFR1 refunds, partial amounts too.\n",
      compareQuestion(["FR1 refunds, partial amounts too."], "The requirements changed", "checkout-ui")],
    ["the count", "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n\nFR3 reports.\n\nFR4 alerts.\n",
      compareCounted(" 3 lines changed.", "The requirements changed", "checkout-ui")],
    ["a line taken out", "# Requirements\n", compareCounted(" 1 line was taken out.", "The requirements changed", "checkout-ui")],
  ] as const) {
    test(`the same over a team's own edit: the question whether to compare names nobody, with ${what}`, () => {
      const { home } = refundsTakenInClone();
      const bob = cloneOf(home.remote, "bob");
      expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
      const intents = join(bob, "aidlc", "spaces", "web", "intents");
      writeFileSync(join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/")),
        "# Requirements for the checkout\n\nFR1 refunds.\n");
      const words = `put these requirements on the plan, ${text.length} letters`;
      leadSays(home.dir, words);
      const sent = leadsOwnChange(home.dir, "requirements.md", words, fileOf(home, text));
      expect(sent.status, sent.out).toBe(0);
      planCommitsOnTop(home, "sam", 50);
      fetchRecords(bob);
      expect(next(bob).question).toBe(question);
    });
  }

  // The header's 'on every Guard Policy': under strict, the stages that used
  // the changed input read as current in the team's build, so it is asked
  // nothing again.
  test("under a strict Guard Policy the approved change reaches a team's build as a fact, and no finished stage is asked about again", () => {
    const { home } = proposed();
    const state = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^(## Runtime State)$/m, "$1\n- **Guard Policy**: strict (set by you)"));
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "strict"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    // The lead shares the plan again, with its Guard Policy.
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toMatch(/^- \*\*Guard Policy\*\*: strict/m);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    fetchRecords(bob);
    const step = next(bob);
    expect(notices(step)).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(step.kind, JSON.stringify(step).slice(0, 600)).toBe("run-stage");
    expect(JSON.stringify(step)).not.toContain("changed after");
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
  });

  // Arden's call on a live run: a team's own edit of its copy was written over
  // by the lead's change. Their edit stays as they left it, the new version
  // goes beside it, said once, and the lead hears it was made on the older one.
  test("a team that edited its copy keeps its edit, gets the lead's new version beside it once, and the lead hears it", () => {
    const { home, alice, record } = refundsTakenInClone();
    // web proposes a change; payments edited its own copy meanwhile.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], bob);
    expect(sent.status, sent.out).toBe(0);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds. FR9 the payments team's own note.\n");
    fetchRecords(home.dir);
    const amended = run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    fetchRecords(alice);
    const beside = `${REQUIREMENTS.replace(/\.md$/, "")}.from-lead.md`;
    expect(stepAfter(alice, "alice-chat").question).toBe(compareQuestion(["FR1 refunds, partial amounts too."]));
    expect(readFileSync(copy, "utf-8")).toBe("# Requirements\n\nFR1 refunds. FR9 the payments team's own note.\n");
    expect(readFileSync(join(record, ...beside.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const goesOn = stepAfter(alice, "alice-chat", "2");
    // Nobody asked yet whether to send that edit to the lead: that offer comes next, as before.
    expect(goesOn.ask_type).toBe("unit-propose");
    expect(notices(goesOn)).toContain("I'm building refunds from your copy as it is. The new text is next to it, at " +
      `aidlc/spaces/payments/intents/${basename(record)}/${beside}.`);
    // Their result tells the lead, once, that their copy was edited on the version before.
    codeGenerated(alice, record);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    fetchRecords(home.dir);
    const heard = "alice's copy of the requirements has their own edit, made on the version before your change, and they kept it: " +
      "what they built uses theirs.";
    const lead = personsChat("lead-chat");
    expect(notices(next(home.dir, lead))).toContain(heard);
    expect(notices(next(home.dir, lead))).not.toContain(heard);
  });

  // A live run: the lead approved a change while web's chat was in Code
  // Generation; web heard nothing until its push 22 minutes later, then that
  // the change came "after checkout-ui was pushed", and no redo was offered.
  test("a change approved while a team's chat is open is heard at its next stage, and one before its push is never called after it", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const chat = personsChat("bob-chat");
    // bob's chat has looked at its claim once already.
    personsNext(bob, chat, "bob-chat");
    // The lead's step puts the change to them, seeing bob's take, and they approve it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    // Its build moves on to its next stage in the same chat: the change is heard there, with no fetch by hand.
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    const statePath = join(record, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: code-generation"));
    const step = personsNext(bob, chat, "bob-chat");
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 500)).toContain("lead changed the requirements");
    expect(notices(step).join(" ")).not.toContain("checkout-ui stays as you pushed it");
  });

  // A live run (decision 34): the lead changed the requirements and approved
  // the redone Requirements Analysis; no team's claim got the change, the
  // team heard nothing, and the agent made up its own question about it.
  test("the lead's own approved change to an input teams build with reaches each of them once; an edit not approved does not", () => {
    const { home, alice } = refundsTakenInClone();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds. FR2 no alerts on refunds.\n");
    // Not approved yet: nothing goes to the teams.
    next(home.dir);
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments ?? []).toEqual([]);
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    const step = personsNext(home.dir, lead, "lead-chat");
    // A Unit not done: the line as it was, nothing added.
    expect(notices(step), JSON.stringify(step).slice(0, 400)).toContain(
      "The requirements you changed are on the plan now, for refunds.",
    );
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice)).join(" ")).toContain("lead changed the requirements");
    // Said once at the lead's project.
    expect(notices(personsNext(home.dir, lead, "lead-chat")).join(" ")).not.toContain("you changed reach");
  });

  // The lead's step keeps a Unit's merge to the second (UNIT_MERGED), and a done Unit counts a change as one it was not
  // rebuilt for only when the change is in a later second (doneUnitsChangedSinceMerge): the test's own run is faster,
  // so a case that changes an input right after the merge first waits out the merge row's second.
  function pastTheMergeSecond(home: PlanHome): void {
    const mergedAt = readAuditShardEvents(home.dir).filter((row) => row.event === "UNIT_MERGED").map((row) => row.timestamp).sort().at(-1);
    expect(mergedAt, "no merge row at the lead's").toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(mergedAt!) + 1000 - Date.now()));
  }

  // A live run: the team's Unit was built, pushed and merged; the lead
  // redid Requirements Analysis with a wording change "so the web team gets
  // it too", and the team's next chat heard nothing.
  test("the lead's own approved change reaches a Unit already done and merged, with the offer of follow-up work", () => {
    // The team's Unit is the only one taken: once it is done, nobody builds a
    // Unit, and the change still reaches it.
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    // The lead hears it is not rebuilt, and with whom it goes back, once for both changes.
    const step = personsNext(home.dir, lead, "lead-chat");
    const told = notices(step);
    expect(told).toContain("The unit of work you changed is on the plan now, for refunds.");
    expectDoneLine(step, "The requirements you changed are on the plan now, for refunds. refunds is already done, so it is not rebuilt, " +
      "and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.", "refunds");
    expect(told.filter((line) => line.includes("already done"))).toHaveLength(1);
    fetchRecords(alice);
    // One offer for both, never one per file.
    const heard = notices(next(alice));
    expect(heard).toContain(
      "lead changed the requirements and the unit of work in the plan, and refunds is already done. Do you want me to start follow-up work for them?",
    );
    expect(heard.filter((line) => line.includes("follow-up work"))).toHaveLength(1);
  });

  test("two changes by two people after the Unit is done are one offer naming each", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    const lead = personsChat("lead-chat");
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    personsNext(home.dir, lead, "lead-chat");
    git(home.dir, ["config", "--local", "user.name", "sam"]);
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    personsNext(home.dir, lead, "lead-chat");
    fetchRecords(alice);
    const heard = notices(next(alice));
    expect(heard).toContain("lead changed the requirements in the plan, sam changed the unit of work in the plan, and refunds is " +
      "already done. Do you want me to start follow-up work for these changes?");
    expect(heard.filter((line) => line.includes("follow-up work"))).toHaveLength(1);
  });

  // A live run: every Unit was done, the lead's own too, so the step after
  // the lead's approved redo was Build and Test, which never sent the change.
  test("the lead's approved change reaches a done team Unit from the lead's step past the Units too", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    // The lead's project is past its Unit stages, at Build and Test.
    const statePath = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace(/^- \[[ -]\] (functional-design|nfr-requirements|nfr-design|infrastructure-design|code-generation) /gm, "- [x] $1 ")
      .replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: build-and-test"));
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, in the lead's new words.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    const step = personsNext(home.dir, lead, "lead-chat");
    expectDoneLine(step, "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
  });

  // The agent's way for the lead's answer to that line: the one Unit it names outright, else the one they mean.
  const routeFor = (unit: string | null): string => "When the person asks to send a Unit already done back to its builder, or to build it " +
    `again here, run \`${withCopyLaunchOptions(`bun .claude/tools/aidlc-orchestrate.ts next --stage code-generation --unit ${unit ?? "<unit>"}`)}\`` +
    `${unit === null ? ", with the name of the Unit they mean," : ""} and follow what it returns.`;

  const ROUTE_START = "send a Unit already done back to its builder";

  // Every form the lead can meet ends "or built here.", and the step that says it hands the agent the way once,
  // in its standing note, never beside the line.
  function expectDoneLine(step: Record<string, unknown>, line: string, unit: string | null): void {
    expect(notices(step), JSON.stringify(step).slice(0, 400)).toContain(line);
    expect(line.endsWith("or built here.")).toBe(true);
    expect(String(step.board_note), JSON.stringify(step).slice(0, 400)).toContain(routeFor(unit));
    expect(String(step.change_notices_note ?? "")).not.toContain(ROUTE_START);
    expect(JSON.stringify(step).split(ROUTE_START)).toHaveLength(2);
  }

  test("the lead's steps hand the agent the way for a done Unit a change reached, from the step that says it, in an ask and in parts, until it is sent back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    const statePath = join(homeRecord, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace(/^- \[[ -]\] (functional-design|nfr-requirements|nfr-design|infrastructure-design|code-generation) /gm, "- [x] $1 ")
      .replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: build-and-test"));
    const lead = personsChat("lead-chat");
    // An ask: the bring-them-up-to-date question at Build and Test carries the line.
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const asked = personsNext(home.dir, lead, "lead-chat");
    expect(asked.ask_type, JSON.stringify(asked).slice(0, 400)).toBe("team-handover");
    expectDoneLine(asked, "The requirements you changed are on the plan now, for refunds. refunds is already done, so it is not rebuilt, " +
      "and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.", "refunds");
    // A step in parts: with a few rules of the team's own, Build and Test's rules come first, and the run-stage
    // that ends them carries a second change's line.
    expect(run(UNIT, ["catch-up"], home.dir).status).toBe(0);
    addTeamRules(home.dir);
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    expect(hook(home.dir, lead, { hook_event_name: "UserPromptSubmit", session_id: "lead-chat", prompt: "/aidlc" }).status).toBe(0);
    let part = run(ORCH, ["next"], home.dir, lead).json ?? {};
    expect(part.kind, JSON.stringify(part).slice(0, 400)).toBe("load-steering");
    for (let parts = 0; part.kind === "load-steering" && parts < 50; parts++) {
      part = run(ORCH, ["continue", String(part.receipt)], home.dir, lead).json ?? {};
    }
    expect(part.kind, JSON.stringify(part).slice(0, 400)).toBe("run-stage");
    expectDoneLine(part, "The unit of work you changed is on the plan now, for refunds. refunds is already done, so it is not rebuilt. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
    // A later step says no such line, and its standing note still hands the way while refunds stays done.
    const after = personsNext(home.dir, lead, "lead-chat");
    expect(notices(after).some((line) => line.endsWith("or built here."))).toBe(false);
    expect(String(after.board_note), JSON.stringify(after).slice(0, 400)).toContain(routeFor("refunds"));
    // Sent back: it is no longer done, and the standing note hands no such way.
    const back = run(UNIT, ["send-back", "refunds", "--person-words", "refunds needs the new requirements"], home.dir);
    expect(back.status, back.out).toBe(0);
    const sentBack = String(next(home.dir).board_note);
    expect(sentBack).toContain("release <unit>");
    expect(sentBack).not.toContain(ROUTE_START);
  });

  test("built here, a done Unit the lead changed is no longer handed to the agent as one to send back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    leadChangesRequirements(home, "said the new way");
    expect(String(next(home.dir).board_note)).toContain(routeFor("refunds"));
    const here = run(UNIT, ["assign", "--here", "refunds", "--person-words", "we build refunds again here"], home.dir);
    expect(here.status, here.out).toBe(0);
    const builtHere = String(next(home.dir).board_note);
    expect(builtHere).toContain("release <unit>");
    expect(builtHere).not.toContain(ROUTE_START);
  });

  // The lead's requirements changed and approved, at the lead's next step in their chat.
  function leadChangesRequirements(home: PlanHome, words: string): Record<string, unknown> {
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), `# Requirements\n\nFR1 refunds, ${words}.\n`);
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    return personsNext(home.dir, personsChat("lead-chat"), "lead-chat");
  }

  test("a done Unit whose builder git had no name for: the lead hears it goes back to its builder", () => {
    // Git with no user.name on alice's computer: her commits still carry a name, the take and the push have none to record.
    const nameless: NodeJS.ProcessEnv = { ...ENV, GIT_AUTHOR_NAME: "nameless", GIT_COMMITTER_NAME: "nameless" };
    const { home, hosts, alice, record } = refundsTakenInClone((clone) => git(clone, ["config", "user.name", ""]), undefined, nameless);
    codeGenerated(alice, record);
    const pushed = run(UNIT, ["push"], alice, nameless);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    expectDoneLine(leadChangesRequirements(home, "said the new way"), "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: its builder hears it from you. " +
      "Say if you want refunds sent back to its builder, or built here.", "refunds");
  });

  test("two done Units built by two teams: the lead hears both are not rebuilt, and picks which goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone(undefined, TWO_BUILDS_PLAN);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    const bob = cloneOf(home.remote, "bob");
    cloneCode(hosts["checkout-api"], bob, "checkout-api", "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const ui = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    mkdirSync(join(bob, "checkout-api", "src"), { recursive: true });
    writeFileSync(join(bob, "checkout-api", "src", "ui.ts"), "export const ui = 1;\n");
    mkdirSync(join(ui, "construction", "checkout-ui", "code-generation"), { recursive: true });
    writeFileSync(join(ui, "construction", "checkout-ui", "code-generation", "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "checkout-ui", version: 1, writes: [{ repo: "checkout-api", path: "src/ui.ts" }],
    }, null, 2)}\n`);
    const pushed = run(UNIT, ["push"], bob);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(hosts["checkout-api"], "checkout-ui", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(planWordAt(home, "checkout-ui")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    expectDoneLine(leadChangesRequirements(home, "for both teams"), "The requirements you changed are on the plan now, for refunds and checkout-ui. " +
      "refunds and checkout-ui are already done, so they are not rebuilt, and AI-DLC sends no notice of the change: their builders hear it from you. " +
      "Say which you want sent back, or built here.", null);
  });

  test("a done Unit, in a chat that already heard AI-DLC sends no notice: the rest of the line stands", () => {
    const { home, hosts, alice, record } = proposed();
    // The lead turns alice's change down in their chat, which says once that AI-DLC sends no notice.
    const lead = personsChat("lead-chat");
    expect(personsNext(home.dir, lead, "lead-chat").ask_type).toBe("unit-amend");
    expect(hook(home.dir, lead, { hook_event_name: "UserPromptSubmit", session_id: "lead-chat", prompt: "turn it down" }).status).toBe(0);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "turn it down"], home.dir, lead);
    expect(down.status, down.out).toBe(0);
    expect(String(down.json?.notice)).toContain("AI-DLC sends no notice of it.");
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    expectDoneLine(leadChangesRequirements(home, "said the new way"), "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt. Say if you want refunds sent back to alice, or built here.", "refunds");
  });

  test("a done Unit and one under way on one line: only the done one is said not rebuilt", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    fetchRecords(home.dir);
    expectDoneLine(leadChangesRequirements(home, "for both teams"), "The requirements you changed are on the plan now, for refunds and checkout-ui. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
  });

  test("a team that left its copy as it was takes the lead's new version, as before", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    // The lead's step puts the change to them, seeing bob's take, and they approve it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(bob);
    expect(notices(next(bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
  });

  // A take the lead's chat had not seen when it approved, or one made after the
  // approval from the plan as last pushed: the lead's next step sends the
  // approved change onto that claim too. The approval is read from the
  // renewed receipt of the lead's Requirements Analysis, which a run has.
  test("a Unit taken while the lead's answer is open hears the approved change at the lead's next step", () => {
    const { home } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    next(home.dir);
    fetchRecords(bob);
    expect(notices(next(bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
  });

  // The approval is on the plan at once, so a take after it reads the approved text there.
  test("a Unit taken after the approval takes the approved change from the plan, with nothing to hear about it", () => {
    const { home } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    next(home.dir);
    fetchRecords(bob);
    expect(notices(next(bob)).join(" ")).not.toContain("lead changed the requirements");
  });

  // A live run: a team's own proposed copy was written back to an older
  // change of the lead's at its next step, while it was told it carries on
  // with its version until the lead decides, and again after the lead
  // approved it.
  test("a team's proposed copy stays its own while the proposal waits; once approved, that is the copy it builds on", () => {
    const { home, alice, record } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!);
    // The lead approves web's change first; it reaches payments too.
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds.\n\nFR2 the checkout shows refunds.\n");
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "show refunds"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    expect(readFileSync(copy, "utf-8")).toBe("# Requirements\n\nFR1 refunds.\n\nFR2 the checkout shows refunds.\n");
    // payments then proposes its own change on that copy: it keeps its version while the lead decides.
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too.\n\nFR2 the checkout shows refunds.\n";
    writeFileSync(copy, theirs);
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "partial refunds"], alice).status).toBe(0);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(theirs);
    // The lead approves it: that is the copy everyone builds on, never rewritten back.
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(theirs);
    fetchRecords(bob);
    next(bob);
    expect(readFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "utf-8")).toBe(theirs);
  });

  test("a team that changed its copy is asked once whether to send it home, and the send is not asked again", () => {
    const { alice, record, home } = refundsTakenInClone();
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, in two steps.\n");
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-propose");
    expect(ask.question).toBe(
      "You changed the requirements here. Do you want me to put your change on refunds's record in checkout-api, for the lead " +
        "to decide? I'd put it there: if the lead approves it, the plan has it for every Unit that uses it.",
    );
    const choices = ask.choices as Array<{ label: string; command?: string }>;
    expect(choices.map((choice) => choice.label)).toEqual(["Put it on the record", "Keep it here only"]);
    expect(String(choices[0].command)).toEndWith(`aidlc-unit.ts propose --input ${REQUIREMENTS} --request-file aidlc/.aidlc-engine/request-text/unit-propose.txt`);
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "send it"], alice).status).toBe(0);
    expect(next(alice).ask_type).not.toBe("unit-propose");
    expect(recordAt(home, "refunds")?.json?.proposals).toEqual([expect.objectContaining({ input: REQUIREMENTS })]);
  });

  test("a pushed build hears an approved change as a fact, with nothing reopened or asked", () => {
    const { home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    // web proposes a change to the input refunds was built with too; the home approves it.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, shown in the UI.\n");
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "the UI shows refunds"], bob).status).toBe(0);
    fetchRecords(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const step = next(alice);
    expect(notices(step)).toContain("lead changed the requirements in the plan; refunds stays as you pushed it.");
    expect(JSON.stringify(step)).not.toContain("Do you want me to redo");
  });

  describe("the builder asks whether the lead has decided", () => {
    type Said = { unit: string; proposals?: Array<{ input: string; answer: string; notice: string }>; unread?: string };
    const saidTo = (alice: string, env: NodeJS.ProcessEnv = ENV): Said => {
      const status = run(UNIT, ["status"], alice, env);
      expect(status.status, status.out).toBe(0);
      return (JSON.parse(status.stdout) as { build: Said }).build;
    };

    test("only the build gets a proposal list, empty before its first proposal", () => {
      const { home, alice } = refundsTakenInClone();
      expect(saidTo(alice)).toEqual({ unit: "refunds", proposals: [] });
      const lead = run(UNIT, ["status"], home.dir);
      expect(lead.status, lead.out).toBe(0);
      expect(JSON.parse(lead.stdout)).not.toHaveProperty("build");
    });

    test("a change the lead has not answered is said to wait", () => {
      const { alice } = proposed();
      expect(saidTo(alice)).toEqual({
        unit: "refunds",
        proposals: [{ input: REQUIREMENTS, answer: "waiting", notice: "Your change to the requirements is waiting for the lead's answer." }],
      });
    });

    test("an approval is told at the ask, with no step of the build taken", () => {
      const { home, alice, record } = proposed();
      next(home.dir);
      expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
      const state = readFileSync(join(record, "aidlc-state.md"), "utf-8");
      const copy = readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8");
      const refs = () => Object.values(home.hosts).map((host) => git(host, ["show-ref"]));
      const before = refs();
      const result = saidTo(alice);
      expect(result.proposals).toEqual([
        { input: REQUIREMENTS, answer: "approved", notice: "The lead approved your change to the requirements." },
      ]);
      expect(saidTo(alice)).toEqual(result);
      expect(refs()).toEqual(before);
      expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toBe(state);
      expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe(copy);
      // The build still hears it at its next step: asking did not use it up.
      expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
    });

    test("a turn-down is told in the lead's words", () => {
      const { home, alice } = proposed();
      next(home.dir);
      expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "partial refunds wait for phase two"], home.dir).status).toBe(0);
      expect(saidTo(alice).proposals).toEqual([
        { input: REQUIREMENTS, answer: "turned down", notice: 'The lead turned down your change to the requirements: "partial refunds wait for phase two".' },
      ]);
    });

    const COULD_NOT = "I could not check the lead's answers for refunds. ";
    const approve = (lead: string): void => {
      next(lead);
      expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], lead).status).toBe(0);
    };
    const APPROVED = [{ input: REQUIREMENTS, answer: "approved", notice: "The lead approved your change to the requirements." }];

    test("the previous builder does not see a waiting decision after release", () => {
      const { home, alice } = proposed();
      expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
      expect(saidTo(alice)).toEqual({
        unit: "refunds", unread: `${COULD_NOT}Your take of refunds no longer stands: it was given back, or the lead opened it again.`,
      });
    });

    test("a check that fails in a way nobody foresaw is said with its reason, and the claims still print", () => {
      const { alice } = proposed();
      expect(saidTo(alice).proposals).toHaveLength(1);
      const kept = Array.from(new Bun.Glob("**/claims-fetched.json").scanSync({ cwd: join(alice, "aidlc"), absolute: true, dot: true }));
      expect(kept).toHaveLength(1);
      writeFileSync(kept[0], "null\n");
      const status = run(UNIT, ["status"], alice);
      expect(status.status, status.out).toBe(0);
      const { build, ...overview } = JSON.parse(status.stdout) as { build: Said };
      expect(overview).toEqual({ claimable: [], claimed: [], waiting: [], claims: {} });
      expect(build.proposals).toBeUndefined();
      expect(build.unread).toStartWith(`${COULD_NOT}The check stopped: `);
    });

    test("a plan the lead moved is read where it went at the first ask, and the build still hears of the move", () => {
      const { home, alice, hosts } = proposed();
      approve(home.dir);
      const moved = run(UNIT, ["share", "--plan", "--repo", "billing"], home.dir);
      expect(moved.status, moved.out).toBe(0);
      const chat = personsChat("alice-asks");
      expect(saidTo(alice, chat)).toEqual({ unit: "refunds", proposals: APPROVED });
      expect(saidTo(alice, chat)).toEqual({ unit: "refunds", proposals: APPROVED });
      const heard = notices(personsNext(alice, chat, "alice-asks"));
      expect(heard.filter((line) => line.endsWith(`moved to billing (${hosts.billing}); this build reads it there now.`))).toHaveLength(1);
      expect(heard).toContain(APPROVED[0].notice);
    });

    test("a builder in a workspace of their own reads a moved plan's answers at the first ask too", () => {
      const { home, alice, record, hosts } = refundsTaken();
      writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
      expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
      approve(home.dir);
      expect(run(UNIT, ["share", "--plan", "--repo", "billing"], home.dir).status).toBe(0);
      expect(saidTo(alice)).toEqual({ unit: "refunds", proposals: APPROVED });
      expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toContain(`- **Home Location**: ${hosts.billing}`);
    });

    test("asking after a turn-down leaves the approved copy to the build's next step, and a new proposal waits again", () => {
      const { home, alice, record } = proposed();
      next(home.dir);
      expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "not now"], home.dir).status).toBe(0);
      const copy = join(record, ...REQUIREMENTS.split("/"));
      const theirs = readFileSync(copy, "utf-8");
      const down = 'The lead turned down your change to the requirements: "not now".';
      expect(saidTo(alice).proposals).toEqual([{ input: REQUIREMENTS, answer: "turned down", notice: down }]);
      expect(readFileSync(copy, "utf-8")).toBe(theirs);
      expect(notices(next(alice)).some((line) => line.startsWith(down))).toBe(true);
      expect(readFileSync(copy, "utf-8")).not.toBe(theirs);
      const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0].at;
      Bun.sleepSync(Math.max(0, Date.parse(firstAt) + 1000 - Date.now()));
      writeFileSync(copy, "# Requirements\n\nFR1 refunds, in one currency only.\n");
      const again = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency"], alice);
      expect(again.status, again.out).toBe(0);
      expect(saidTo(alice).proposals?.map((entry) => entry.answer)).toEqual(["waiting"]);
    });

    test("a Unit someone else took after the lead opened it again is said so, with who has it", () => {
      const { home, alice, hosts } = proposed();
      expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
      const bob = teamWorkspace(hosts, "bob");
      const took = takeIn("payments", ["refunds", ...planFrom(home)], bob);
      expect(took.status, took.out).toBe(0);
      const { proposals, unread } = saidTo(alice);
      expect(proposals).toBeUndefined();
      expect(unread).toStartWith(`${COULD_NOT}refunds was taken by bob`);
    });

    test("a plan moved to a place that cannot be read is said as the build says it", () => {
      const { home, alice, hosts } = proposed();
      const moved = run(UNIT, ["share", "--plan", "--repo", "billing"], home.dir);
      expect(moved.status, moved.out).toBe(0);
      renameSync(hosts.billing, `${hosts.billing}.away`);
      const { proposals, unread } = saidTo(alice);
      expect(proposals).toBeUndefined();
      expect(unread).toStartWith(`${COULD_NOT}The plan of `);
      expect(unread).toContain(`moved to billing (${hosts.billing}), which could not be read (`);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("read-only Git metadata leaves the answer unavailable, not waiting", () => {
      const { home, alice } = proposed();
      next(home.dir);
      expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
      const dotGit = join(alice, ".git");
      try {
        expect(spawnSync("chmod", ["-R", "a-w", dotGit]).status).toBe(0);
        const result = saidTo(alice);
        expect(result.proposals).toBeUndefined();
        expect(result.unread).toStartWith(`${COULD_NOT}What was read from `);
        expect(result.unread).toContain("reached this workspace, but its .git cannot be written in this session");
        // Asked again in the same chat, it is said the short way, as a step says it.
        expect(saidTo(alice).unread).toBe(`${COULD_NOT}News from checkout-api and billing could not be taken in here: this workspace's .git cannot be written in this session, so what you see may be behind.`);
      } finally {
        spawnSync("chmod", ["-R", "u+w", dotGit]);
      }
    });

    test("a cached answer is not current once the remote plan disappears", () => {
      const { home, alice } = proposed();
      expect(saidTo(alice).proposals?.[0].answer).toBe("waiting");
      git(Object.values(home.hosts)[0], ["update-ref", "-d", planRefOf(home.id8)]);
      const result = saidTo(alice);
      expect(result.proposals).toBeUndefined();
      expect(result.unread).toMatch(/^I could not check the lead's answers for refunds\. The plan of \S+ is no longer in checkout-api\.$/);
    });

    test("a home that does not answer is said so, not read as no decision", () => {
      const { home, alice, hosts } = proposed();
      const away = Object.values(hosts).concat(home.remote).map((path) => [path, `${path}.away`] as const);
      for (const [path, to] of away) renameSync(path, to);
      try {
        const said = saidTo(alice);
        expect(said.proposals).toBeUndefined();
        expect(said.unread).toStartWith(`${COULD_NOT}checkout-api and billing could not be read just now (`);
        expect(said.unread).toContain("), so news from them may be behind. If the plan of ");
      } finally {
        for (const [path, to] of away) renameSync(to, path);
      }
    });
  });

  test("turned down: the team hears the owner's words and carries on with the approved one", () => {
    const { home, alice } = proposed();
    next(home.dir);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "partial refunds wait for phase two"], home.dir);
    expect(down.status, down.out).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      'The lead turned down your change to the requirements: "partial refunds wait for phase two". I\'m carrying on with the approved one.',
    );
  });

  // A build edits its copy, sends it, and the lead turns it down: before alice's
  // next look, her copy still holds the turned-down text.
  const REJECTED = "# Requirements\n\nFR1 refunds, partial amounts too.\n";
  const CARRYING_ON = 'The lead turned down your change to the requirements: "full refunds only". I\'m carrying on with the approved one.';
  const PUT_BACK = "I put the approved requirements back in your copy.";
  const askedMarks = (record: string) => readdirSync(join(record, ".aidlc-engine")).filter((name) => name.startsWith("unit-propose-"));
  function turnedDownInPlace(text = REJECTED, take: () => ReturnType<typeof refundsTakenInClone> = refundsTakenInClone) {
    const taken = take();
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    const approved = readFileSync(copy, "utf-8");
    writeFileSync(copy, text);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    next(taken.home.dir);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], taken.home.dir);
    expect(down.status, down.out).toBe(0);
    fetchRecords(taken.alice);
    const shown = relative(taken.alice, copy).replaceAll("\\", "/");
    return { ...taken, copy, approved, shown };
  }

  test("turned down with the copy still holding that text: the approved one is put back, once, with no new file", () => {
    const { alice, record, copy, approved } = turnedDownInPlace();
    const files = readdirSync(dirname(copy)).sort();
    const said = notices(next(alice));
    expect(said).toContain(CARRYING_ON);
    expect(said).toContain(`${PUT_BACK} Ask me if you want your text back.`);
    expect(readFileSync(copy, "utf-8")).toBe(approved);
    expect(readdirSync(dirname(copy)).sort()).toEqual(files);
    // The look took the mark of the question away.
    expect(askedMarks(record)).toEqual([]);
    // The same text put there after that is their own choice.
    writeFileSync(copy, REJECTED);
    const later = notices(next(alice)).join(" ");
    expect(later).not.toContain(PUT_BACK);
    expect(later).not.toContain("carrying on with the approved one");
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
  });

  test("turned down after further edits to the copy: it stays as they left it, and the line says so", () => {
    const { home, alice, record, copy, shown } = turnedDownInPlace();
    const edit = `${REJECTED}FR2 in one currency.\n`;
    writeFileSync(copy, edit);
    expect(notices(next(alice))).toContain(
      'The lead turned down your change to the requirements: "full refunds only". ' +
        `You've changed your copy since you asked, so I left it alone and I'm carrying on with it: ${shown}`,
    );
    expect(readFileSync(copy, "utf-8")).toBe(edit);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    fetchRecords(home.dir);
    expect(notices(next(home.dir))).toContain(
      "You turned down alice's change to the requirements, and when they pushed, their copy was not the same as your text: what they built uses theirs.",
    );
  });

  // Windows keeps a read-only folder writable, so the write cannot be refused there.
  test.skipIf(process.platform === "win32")("turned down where the copy cannot be written: it stays and the line says how to recover", () => {
    const { alice, copy, shown } = turnedDownInPlace();
    chmodSync(dirname(copy), 0o555);
    try {
      const said = notices(next(alice)).join(" ");
      expect(said).toContain("Your copy still has the text that was turned down, and I'm carrying on with it. " +
        `To use the approved requirements, ask the lead for them and save them over ${shown}`);
      expect(said).not.toContain("carrying on with the approved one");
      expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    } finally {
      chmodSync(dirname(copy), 0o755);
    }
  });

  test("turned down text sent from a file: the untouched copy is left alone", () => {
    const { home, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const approved = readFileSync(copy, "utf-8");
    const draft = join(alice, "draft-requirements.md");
    writeFileSync(draft, REJECTED);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--file", draft, "--person-words", "partial amounts"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const said = notices(next(alice));
    expect(said).toContain(CARRYING_ON);
    expect(said.join(" ")).not.toContain(PUT_BACK);
    expect(readFileSync(copy, "utf-8")).toBe(approved);
  });

  // The lead's newer text lies beside their copy, so there is none to ask the lead for.
  test("turned down, their text put back on purpose, then the lead changes that input: a new chat hears that the copy still has it, and nothing of asking for the approved one", () => {
    const { home, alice, copy } = turnedDownInPlace();
    next(alice);
    writeFileSync(copy, REJECTED);
    leadChanges(home, STORE_CREDIT, alice);
    const said = notices(personsNext(alice, personsChat("alice-later"), "alice-later"));
    expect(readFileSync(besideOf(copy), "utf-8")).toBe(STORE_CREDIT);
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    expect(said).toContain('The lead turned down your change to the requirements: "full refunds only". ' +
      "Your copy still has the text that was turned down, and I'm carrying on with it.");
    expect(said.join(" ")).not.toContain("ask the lead for");
  });

  // The chat heard the lead's answer; a later edit of the copy is the builder's own, and is no reason to tell it again.
  test("turned down, then the copy changed again: the chat that heard the answer is not told it a second time", () => {
    const { alice, copy } = turnedDownInPlace();
    const chat = personsChat("alice-chat");
    expect(notices(personsNext(alice, chat, "alice-chat"))).toContain(CARRYING_ON);
    for (const text of [REJECTED, `${REJECTED}FR2 in one currency.\n`]) {
      writeFileSync(copy, text);
      expect(notices(personsNext(alice, chat, "alice-chat")).join(" ")).not.toContain("The lead turned down");
      expect(readFileSync(copy, "utf-8")).toBe(text);
    }
  });

  // Each time their file is written, the chat says so, a second time in one chat too.
  test("a second change turned down in the chat that heard the first: the copy goes back again, and the chat says so again", () => {
    const { home, alice, copy, approved } = turnedDownInPlace();
    const chat = personsChat("alice-chat");
    expect(notices(personsNext(alice, chat, "alice-chat")).join(" ")).toContain(PUT_BACK);
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, in one currency only.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency"], alice).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const said = notices(personsNext(alice, chat, "alice-chat")).join(" ");
    expect(readFileSync(copy, "utf-8")).toBe(approved);
    expect(said).toContain(PUT_BACK);
    expect(notices(personsNext(alice, chat, "alice-chat")).join(" ")).not.toContain(PUT_BACK);
  });

  test("turned down with the copy written with CRLF: the approved text is put back with the copy's own line endings", () => {
    const { alice, copy, approved } = turnedDownInPlace(REJECTED.replace(/\n/g, "\r\n"));
    expect(notices(next(alice)).join(" ")).toContain(PUT_BACK);
    expect(readFileSync(copy, "utf-8")).toBe(approved.replace(/\n/g, "\r\n"));
  });

  // The text a builder kept after the no is their own edit: the lead's next change of that input is put beside it, and
  // they are asked whether to compare the two.
  const STORE_CREDIT_LINE = "FR1 refunds, by store credit too.";
  const TAKEN_IN = "lead changed the requirements in the plan; refunds uses the new version from here.";
  const TWO_RULES = `${STORE_CREDIT}\nFR2 receipts.\n`;
  function leadChanges(home: { dir: string }, text: string, dir: string) {
    const words = `change the requirements, ${text.length} letters`;
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, "requirements.md", words, fileOf(home, text));
    expect(sent.status, sent.out).toBe(0);
    fetchRecords(dir);
  }

  for (const [where, take] of [["", refundsTakenInClone], [", in a workspace with no remote", refundsTaken]] as const) {
    test(`turned down, their text put back on purpose, then the lead changes that input: theirs stays with the new version beside it, and the lead hears it${where}`, () => {
      const { home, alice, record, copy } = turnedDownInPlace(REJECTED, take);
      const chat = personsChat("alice-chat");
      expect(notices(personsNext(alice, chat, "alice-chat")).join(" ")).toContain(PUT_BACK);
      writeFileSync(copy, REJECTED);
      personsNext(alice, chat, "alice-chat");
      leadChanges(home, STORE_CREDIT, alice);
      const step = personsNext(alice, chat, "alice-chat");
      expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
      expect(readFileSync(besideOf(copy), "utf-8")).toBe(STORE_CREDIT);
      expect(step.question).toBe(compareQuestion([STORE_CREDIT_LINE]));
      expect(notices(personsNext(alice, chat, "alice-chat")).join(" ")).not.toContain("changed the requirements in the plan");
      codeGenerated(alice, record);
      expect(run(UNIT, ["push"], alice).status).toBe(0);
      fetchRecords(home.dir);
      expect(notices(next(home.dir))).toContain(
        "You turned down alice's change to the requirements, and when they pushed, their copy was not the same as your text: what they built uses theirs.",
      );
    });
  }

  test("turned down, their text put back, then two changes of the lead's: the newest is the one beside it; taken by hand, it is their copy and the lead hears nothing of an edit", () => {
    const { home, alice, record, copy } = turnedDownInPlace();
    next(alice);
    writeFileSync(copy, REJECTED);
    for (const text of [STORE_CREDIT, TWO_RULES]) {
      leadChanges(home, text, alice);
      next(alice);
      expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
      expect(readFileSync(besideOf(copy), "utf-8")).toBe(text);
    }
    writeFileSync(copy, TWO_RULES);
    expect(next(alice).ask_type).toBeUndefined();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    fetchRecords(home.dir);
    expect(notices(next(home.dir)).join(" ")).not.toContain("their copy was not the same as your text");
  });

  // Nothing is chosen before the no is heard: the copy they proposed takes the lead's newer text, as an answer to it.
  test("the no and the lead's own change heard at one look: the copy takes the lead's new version", () => {
    const { home, alice, copy } = turnedDownInPlace();
    leadChanges(home, STORE_CREDIT, alice);
    const said = notices(next(alice));
    expect(said).toContain(CARRYING_ON);
    expect(said).toContain(TAKEN_IN);
    expect(readFileSync(copy, "utf-8")).toBe(STORE_CREDIT);
    expect(existsSync(besideOf(copy))).toBe(false);
  });

  test("the lead changes the input while their change waits, then turns it down: the copy takes the lead's new version", () => {
    const { home, alice, record } = proposed();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    leadChanges(home, STORE_CREDIT, alice);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const said = notices(next(alice));
    expect(said).toContain(CARRYING_ON);
    expect(said).toContain(TAKEN_IN);
    expect(readFileSync(copy, "utf-8")).toBe(STORE_CREDIT);
    expect(existsSync(besideOf(copy))).toBe(false);
  });

  // The amendment taken before is read again at the look that hears the no: that read leaves the mark the put-back needs.
  test("turned down on an input whose earlier change of the lead's was taken in: put back once, and their text kept after that has the next version beside it", () => {
    const { home, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    leadChanges(home, STORE_CREDIT, alice);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(STORE_CREDIT);
    writeFileSync(copy, REJECTED);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice)).join(" ")).toContain(PUT_BACK);
    expect(readFileSync(copy, "utf-8")).toBe(STORE_CREDIT);
    writeFileSync(copy, REJECTED);
    next(alice);
    leadChanges(home, TWO_RULES, alice);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    expect(readFileSync(besideOf(copy), "utf-8")).toBe(TWO_RULES);
  });

  // A chat open over an update heard the answer from the release before, whose sends left no time of their own on the mark.
  test("turned down, sent and heard on the release before: that chat is not told again, and the copy is never touched", () => {
    const { alice, home, record, copy } = turnedDownInPlace();
    const chat = personsChat("alice-chat");
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "alice-chat", prompt: "/aidlc" }).status).toBe(0);
    const at = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    markPersonLinesHeard(alice, "alice-chat", [`${REQUIREMENTS}@${at}\u0000${CARRYING_ON}`]);
    // Its mark is the question's, from before the send.
    const mark = join(record, ".aidlc-engine", askedMarks(record)[0]);
    const noted = JSON.parse(readFileSync(mark, "utf-8")) as { at: string };
    writeFileSync(mark, JSON.stringify({ ...noted, at: new Date(Date.parse(noted.at) - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z") }));
    const said = notices(next(alice, chat)).join(" ");
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    expect(said).not.toContain("The lead turned down");
    expect(said).not.toContain(PUT_BACK);
    // Another chat hears what the copy holds.
    expect(notices(personsNext(alice, personsChat("alice-later"), "alice-later")).join(" ")).toContain("Your copy still has the text that was turned down");
    // The lead's next change is put beside it, as with any edit of theirs.
    leadChanges(home, STORE_CREDIT, alice);
    expect(next(alice, chat).question).toBe(compareQuestion([STORE_CREDIT_LINE]));
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    expect(readFileSync(besideOf(copy), "utf-8")).toBe(STORE_CREDIT);
  });

  test("turned down after the Unit is done and merged: its copy stays as it was built with, and nothing says the work carries on", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, REJECTED);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const said = notices(next(alice));
    expect(said).toContain('The lead turned down your change to the requirements: "full refunds only".');
    expect(said.join(" ")).not.toContain(PUT_BACK);
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    // They chose nothing there: the lead's next change is taken in, with the offer for a done Unit.
    leadChanges(home, STORE_CREDIT, alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
    expect(readFileSync(copy, "utf-8")).toBe(STORE_CREDIT);
  });

  // The once is the mark of the question about that very text, so nothing new is left in the build's engine folder.
  test("a change put on the record from the question, then turned down: the copy is put back, and the engine folder has no file it had no name for", () => {
    const { home, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const approved = readFileSync(copy, "utf-8");
    const marks = () => readdirSync(join(record, ".aidlc-engine")).filter((name) => name.endsWith(".json")).sort();
    next(alice);
    const before = marks();
    writeFileSync(copy, REJECTED);
    expect(next(alice).ask_type).toBe("unit-propose");
    const asked = marks().filter((name) => !before.includes(name));
    expect(asked).toEqual([expect.stringMatching(/^unit-propose-inception_requirements-analysis_requirements\.md-[0-9a-f]{12}\.json$/)]);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice)).join(" ")).toContain(PUT_BACK);
    expect(readFileSync(copy, "utf-8")).toBe(approved);
    expect(marks()).toEqual(before);
    // Their text there again is on the record already: it is not asked about.
    writeFileSync(copy, REJECTED);
    expect(next(alice).ask_type).toBeUndefined();
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
  });

  // alice's build carried on at a second computer: what a clone brings is all it has, so no mark of the question.
  function carriedOnAtLaptop({ home, hosts, alice, copy }: ReturnType<typeof turnedDownInPlace>) {
    git(alice, ["add", "-A", "aidlc"]);
    git(alice, ["commit", "-q", "-m", "refunds build"]);
    git(alice, ["push", "-q", "origin", "HEAD:main"]);
    const laptop = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) cloneCode(host, laptop, name, "alice");
    expect(takeIn("payments", ["refunds", ...planFrom(home)], laptop).json).toMatchObject({ resumed: true });
    fetchRecords(laptop);
    const there = join(laptop, relative(alice, copy));
    return { laptop, there, look: () => notices(next(laptop)).join(" "), shown: relative(laptop, there).replaceAll("\\", "/") };
  }

  for (const heardBefore of [true, false]) {
    test(`turned down, a second computer never writes the copy at its first look: ${heardBefore ? "their text put back on purpose after the answer was heard" : "the answer heard there first"}`, () => {
      const t = turnedDownInPlace();
      if (heardBefore) {
        next(t.alice);
        writeFileSync(t.copy, REJECTED);
      }
      const { laptop, there, look, shown } = carriedOnAtLaptop(t);
      const said = look();
      expect(readFileSync(there, "utf-8")).toBe(REJECTED);
      expect(said).toContain('The lead turned down your change to the requirements: "full refunds only". Your copy still has the text ' +
        `that was turned down, and I'm carrying on with it. To use the approved requirements, ask the lead for them and save them over ${shown}`);
      expect(said).not.toContain(PUT_BACK);
      look();
      expect(readFileSync(there, "utf-8")).toBe(REJECTED);
      // The lead's next change is put beside it there too.
      leadChanges(t.home, STORE_CREDIT, laptop);
      expect(next(laptop).question).toBe(compareQuestion([STORE_CREDIT_LINE]));
      expect(readFileSync(there, "utf-8")).toBe(REJECTED);
      expect(readFileSync(besideOf(there), "utf-8")).toBe(STORE_CREDIT);
    });
  }

  // A limit: that computer has no note that her text was kept over the lead's, and none is made there.
  test("a second computer that got the lead's version beside her copy with the clone: not asked whether to compare, and the copy is as it was", () => {
    const t = turnedDownInPlace();
    next(t.alice);
    writeFileSync(t.copy, REJECTED);
    leadChanges(t.home, STORE_CREDIT, t.alice);
    expect(next(t.alice).question).toBe(compareQuestion([STORE_CREDIT_LINE]));
    const { laptop, there } = carriedOnAtLaptop(t);
    const step = next(laptop);
    expect(step.ask_type).toBeUndefined();
    expect(notices(step).join(" ")).not.toContain("changed the requirements");
    expect(readFileSync(there, "utf-8")).toBe(REJECTED);
    expect(readFileSync(besideOf(there), "utf-8")).toBe(STORE_CREDIT);
  });

  // With no way to the record that computer cannot know the text is on it, so it asks about it: that mark is its own.
  for (const clock of ["right", "an hour slow"]) test(`turned down, a second computer offline at its first step asks about the text; back online it still never writes the copy (its clock ${clock})`, () => {
    const t = turnedDownInPlace();
    git(t.alice, ["add", "-A", "aidlc"]);
    git(t.alice, ["commit", "-q", "-m", "refunds build"]);
    git(t.alice, ["push", "-q", "origin", "HEAD:main"]);
    const laptop = cloneOf(t.home.remote, "alice");
    for (const [name, host] of Object.entries(t.hosts)) cloneCode(host, laptop, name, "alice");
    const there = join(laptop, relative(t.alice, t.copy));
    inSpace(laptop, "payments");
    expect(run(UTILITY, ["intent", "switch", basename(t.record)], laptop).status).toBe(0);
    const hosts = Object.values(t.hosts);
    for (const host of hosts) renameSync(host, `${host}-away`);
    const offline = next(laptop);
    for (const host of hosts) renameSync(`${host}-away`, host);
    expect(offline.ask_type, JSON.stringify(offline).slice(0, 600)).toBe("unit-propose");
    if (clock !== "right") {
      const mark = join(laptop, relative(t.alice, t.record), ".aidlc-engine", askedMarks(join(laptop, relative(t.alice, t.record)))[0]);
      const noted = JSON.parse(readFileSync(mark, "utf-8")) as { at: string };
      writeFileSync(mark, JSON.stringify({ ...noted, at: new Date(Date.parse(noted.at) - 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z") }));
    }
    // The next day's chat reaches the record.
    const said = notices(personsNext(laptop, personsChat("next-day"), "next-day")).join(" ");
    expect(readFileSync(there, "utf-8")).toBe(REJECTED);
    expect(said).toContain("Your copy still has the text that was turned down");
  });

  test("turned down, sent without the question: that question's mark stands until the answer is heard; with no mark the copy is never touched", () => {
    const { alice, record, copy } = turnedDownInPlace();
    const marks = askedMarks(record);
    for (const mark of marks) rmSync(join(record, ".aidlc-engine", mark));
    const said = notices(next(alice)).join(" ");
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
    expect(said).toContain("Your copy still has the text that was turned down");
    expect(marks).toEqual([expect.stringMatching(/^unit-propose-inception_requirements-analysis_requirements\.md-[0-9a-f]{12}\.json$/)]);
  });

  // The engine's own bookkeeping never stands between the builder and what they asked for.
  test("a mark that cannot be taken away never holds the send back; turned down, that copy is never touched", () => {
    const { home, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, REJECTED);
    expect(next(alice).ask_type).toBe("unit-propose");
    const mark = join(record, ".aidlc-engine", askedMarks(record)[0]);
    rmSync(mark);
    mkdirSync(mark);
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toMatchObject({ proposed: true });
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice)).join(" ")).toContain("Your copy still has the text that was turned down");
    expect(readFileSync(copy, "utf-8")).toBe(REJECTED);
  });

  test("a change its host refuses is not on the record: its mark goes again, so the question about it still comes", () => {
    const { hosts, alice, record } = refundsTakenInClone();
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'no pushes today' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), REJECTED);
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice);
    expect(sent.status).not.toBe(0);
    expect(sent.out).toContain("no pushes today");
    expect(askedMarks(record)).toEqual([]);
    expect(next(alice).ask_type).toBe("unit-propose");
  });

  // No stage of this build finished with their text: what they pushed is not said to be built with it.
  test("turned down after a push with no stage made with their text: nothing says what was pushed was built with it", () => {
    const { home, alice, record } = refundsTakenInClone();
    const copy = join(record, ...REQUIREMENTS.split("/"));
    codeGenerated(alice, record);
    writeFileSync(copy, REJECTED);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const said = notices(next(alice)).join(" ");
    expect(said).toContain(PUT_BACK);
    expect(said).not.toContain("What you pushed");
  });

  test("turned down with the copy gone: the line says which file to look at, and nothing is written", () => {
    const { alice, copy, shown } = turnedDownInPlace();
    rmSync(copy);
    expect(notices(next(alice)).join(" ")).toContain(`I can't open your copy. Please check it: ${shown}`);
    expect(existsSync(copy)).toBe(false);
  });

  // The fork leg (P2): the lead's words ended in a full stop, and the line put
  // another after the quote.
  for (const words of ["Partial refunds wait for phase two.", "Not this time!", "Can it wait?"]) {
    test(`turned down in words that end in ${words.at(-1)}: no second stop after them`, () => {
      const { home, alice } = proposed();
      next(home.dir);
      const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", words], home.dir);
      expect(down.status, down.out).toBe(0);
      fetchRecords(alice);
      expect(notices(next(alice))).toContain(
        `The lead turned down your change to the requirements: "${words}" I'm carrying on with the approved one.`,
      );
    });
  }

  // Someone else's words in a line the agent speaks from: their double quotes
  // and backticks read as single quotes, so they cannot end the quote and what
  // they marked stays marked, and their line breaks read on one line.
  test("a team's words with quotes, backticks and a line break: the owner's question quotes them on one line", () => {
    const taken = refundsTakenInClone();
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const words = 'refunds need "partial" amounts\nin `cents`';
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", words], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    const ask = next(taken.home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-amend");
    expect(String(ask.question)).toStartWith("alice proposes a change to the requirements for refunds (\"refunds need 'partial' amounts in 'cents'\").");
  });

  test("turned down in words with quotes, backticks and a line break: the team hears them on one line", () => {
    const { home, alice } = proposed();
    next(home.dir);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", 'not "now"\nafter `v2`'], home.dir);
    expect(down.status, down.out).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "The lead turned down your change to the requirements: \"not 'now' after 'v2'\". I'm carrying on with the approved one.",
    );
  });

  test("the answer is the person's: only with a turn of theirs behind it", () => {
    const { home } = proposed();
    const guarded: NodeJS.ProcessEnv = { ...ENV, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "" };
    next(home.dir);
    const early = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir, guarded);
    expect(early.status).not.toBe(0);
    expect(String(early.json?.error)).toStartWith("The answer to a proposed change is the person's own word: ask them first, then run this with their words.");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    const theirs = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir, guarded);
    expect(theirs.status, theirs.out).toBe(0);
  });

  test("asked once: after the person spoke without answering, the board says it waits on its row and offers it, once each", () => {
    const { home } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, home.dir);
    const step = next(home.dir);
    expect(step.ask_type).not.toBe("unit-amend");
    expect(String(step.narration)).toContain("taken by alice; the change alice proposed to the requirements waits for your answer");
    const proposedAt = `aidlc/spaces/default/intents/${HOME_RECORD}/.aidlc-engine/proposed/refunds/${REQUIREMENTS}`;
    expect((step.offers as Array<{ question: string }>).map((offer) => offer.question)).toContain(
      `alice proposes a change to the requirements for refunds ("refunds need partial amounts"). Their version is at ${proposedAt}. ` +
        "Approve it for every Unit that uses it, or turn it down?",
    );
    expect(JSON.stringify(step)).not.toContain("approve it or turn it down when you are ready");
  });

  test("a file name only one waiting change ends with names it; its answer is recorded under that change's own path", () => {
    const { home, alice } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe("The requirements are changed here and on the plan, for refunds.");
    expect(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")), "utf-8"))
      .toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const word = planWordAt(home, "refunds") as { answers?: Array<{ input: string }>; amendments?: Array<{ input: string }> };
    expect(word.answers?.map((entry) => entry.input)).toEqual([REQUIREMENTS]);
    expect(word.amendments?.map((entry) => entry.input)).toEqual([REQUIREMENTS]);
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "SHARED_INPUT_AMENDED")
      .map((row) => auditBlockField(row.block, "Input"))).toEqual([REQUIREMENTS]);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
  });

  test("a name that matches no waiting change, or only part of a file name, is refused with the change that does wait, and nothing is recorded", () => {
    const { home } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    for (const given of ["ments.md", "contract-summary.md"]) {
      const refused = run(UNIT, ["amend", "refunds", "--input", given, "--answer", "approve", "--person-words", "yes"], home.dir);
      expect(refused.status).not.toBe(0);
      expect(String(refused.json?.error ?? refused.out)).toBe(`refunds has no change to ${given} waiting for an answer. ` +
        `The change alice proposed to the requirements (${REQUIREMENTS}) waits for your answer.`);
    }
    expect((planWordAt(home, "refunds") as { answers?: unknown[] } | undefined)?.answers ?? []).toEqual([]);
  });

  test("two waiting changes are both named, in the record's order, and nothing is recorded", () => {
    const { home, alice, record } = proposed();
    const UNITS = "inception/units-generation/unit-of-work.md";
    writeFileSync(join(record, ...UNITS.split("/")), "# Units of work\n\nrefunds (partial too), checkout-ui, reporting.\n");
    expect(run(UNIT, ["propose", "--input", "unit-of-work.md", "--person-words", "partial refunds unit"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const refused = run(UNIT, ["amend", "refunds", "--input", "contract-summary.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error ?? refused.out)).toBe("refunds has no change to contract-summary.md waiting for an answer. " +
      `The changes alice proposed to the requirements (${REQUIREMENTS}) and the unit of work (${UNITS}) wait for your answer.`);
    expect((planWordAt(home, "refunds") as { answers?: unknown[] } | undefined)?.answers ?? []).toEqual([]);
  });

  test("one reader of a file name for propose and amend: the path itself, else every path ending with it on a folder boundary", async () => {
    const { inputsNamed } = await import("../../dist/claude/.claude/tools/aidlc-unit-teams.ts");
    const UNITS = "inception/units-generation/unit-of-work.md";
    // Two paths ending with the name: amend names neither.
    expect(inputsNamed(["inception/a/notes.md", "inception/b/notes.md"], "notes.md")).toEqual(["inception/a/notes.md", "inception/b/notes.md"]);
    expect(inputsNamed([REQUIREMENTS, UNITS], REQUIREMENTS)).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "requirements.md")).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "requirements")).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "ments.md")).toEqual([]);
  });

  // With nothing of that Unit's waiting, the refusal names the way on for a change nobody proposed: the lead's own
  // form, for the one shared input the name matches. Where another change of that Unit waits, it names that instead.
  const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leadsOwnWay = (unit: string, given: string, name: string, input: string) => new RegExp(
    `^${esc(`${unit} has no change to ${given} waiting for an answer. When the lead wants to change the ${name} themselves, run \``)}` +
      `[^\`]* amend --input ${esc(input)} ${esc("[--file <file with the new text>]")} [^\`]*` +
      `${esc("` on their word (show them the text first when you wrote it): it goes on the plan and to the teams building with it.")}$`,
  );

  test("a Unit given back keeps its change waiting, and a name for it is refused naming no change, only the lead's own way", () => {
    const { home } = proposed();
    expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
    const refused = run(UNIT, ["amend", "refunds", "--input", "contract-summary.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(refused.json?.error ?? refused.out)).toMatch(
      leadsOwnWay("refunds", "contract-summary.md", "contract summary", "inception/contract-design/contract-summary.md"),
    );
  });

  test("with no change waiting, or the Unit not there, the refusal names no change and names the lead's own way on", () => {
    const { home } = refundsTakenInClone();
    const none = run(UNIT, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(none.json?.error ?? none.out)).toMatch(leadsOwnWay("refunds", "requirements.md", "requirements", REQUIREMENTS));
    const unknown = run(UNIT, ["amend", "nosuch", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(unknown.json?.error ?? unknown.out)).toMatch(leadsOwnWay("nosuch", "requirements.md", "requirements", REQUIREMENTS));
  });

  test("a Unit already done hears it with an offer of follow-up work, and is never reopened", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("payments", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const copy = join(readdirSync(join(bob, "aidlc", "spaces", "payments", "intents")).map((name) => join(bob, "aidlc", "spaces", "payments", "intents", name)).find((dir) => dir.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, with receipts.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, receipts"], home.dir).status).toBe(0);
    const before = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
    const after = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    expect(after.match(/^- \[.\] [a-z-]+ /gm)).toEqual(before.match(/^- \[.\] [a-z-]+ /gm));
  });

  // The lead's line for the same act: a team's change they approve reaches a Unit already done and merged. It is
  // not rebuilt, and whether it goes back to its builder or is built here is the lead's to say, as after a redo.
  test("a team's change the lead approves that reaches a Unit already done and merged says it is not rebuilt, and to whom it goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    pastTheMergeSecond(home);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("payments", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const copy = join(readdirSync(join(bob, "aidlc", "spaces", "payments", "intents")).map((name) => join(bob, "aidlc", "spaces", "payments", "intents", name)).find((dir) => dir.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, with receipts.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    const approved = run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, receipts"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui. refunds is already " +
      "done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back " +
      "to alice, or built here.");
    // The way for the lead's answer comes with the lead's next step.
    expect(String(next(home.dir).board_note)).toContain(routeFor("refunds"));
  });

  // The proposing team's own change, approved as it sent it after its Unit was done: the text is its own, so the line
  // names nothing as left on the old text.
  test("a team's own change the lead approves as sent after its Unit is done and merged names nothing as not rebuilt", () => {
    const { home, hosts, alice, record } = proposed();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial amounts"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds.");
  });

  // The proposing team's change approved with the lead's own text of it, after its Unit was done: the text is not the
  // one it sent, so it is named as not rebuilt.
  test("a team's own change the lead approves with their own text after its Unit is done and merged names it as not rebuilt", () => {
    const { home, hosts, alice, record } = proposed();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const own = join(home.dir, "lead-requirements.md");
    writeFileSync(own, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--file", own,
      "--person-words", "approve it with my wording"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds. refunds is already done, so it is " +
      "not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.");
  });

  // A team's live run: on the first day of parallel building the lead put two teams' changes to a shared input
  // together by hand, and with no way to send it, carried the file to a builder to propose it back to them.
  test("the lead's own change to a shared input, given as a file, goes on the plan and reaches every team building with it once", () => {
    const { home, alice } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    // The stage that made it has its receipt, which the lead's change renews with their words.
    receiptHere(home.dir);
    fetchRecords(home.dir);
    next(home.dir);
    const rows = amendedRows(home.dir).length;
    const answered = readAuditShardEvents(home.dir).filter((row) => row.event === "QUESTION_ANSWERED").length;
    const words = "add refunds by store credit to the requirements and send it to the teams";
    const id = leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, "requirements.md", words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true,
      input: REQUIREMENTS,
      notice: "The requirements are changed here and on the plan, for refunds and checkout-ui: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
    });
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    for (const unit of ["refunds", "checkout-ui"]) {
      expect(amendmentsOf(home, unit), unit).toBe(1);
      expect((planWordAt(home, unit) as { answers?: unknown[] }).answers ?? [], unit).toEqual([]);
    }
    // The lead's words on the record, with the message they came in, and no team named as proposing it.
    const added = amendedRows(home.dir).slice(rows);
    expect(added.length).toBeGreaterThan(0);
    for (const row of added) {
      expect(auditBlockField(row.block, "Input")).toBe(REQUIREMENTS);
      expect(auditBlockField(row.block, "Person Words")).toBe(words);
      expect(auditBlockField(row.block, "Message Id")).toBe(id);
      expect(auditBlockField(row.block, "Proposed By")).toBeNull();
    }
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "QUESTION_ANSWERED").length).toBe(answered);
    for (const [dir, unit] of [[alice, "refunds"], [bob, "checkout-ui"]] as const) {
      fetchRecords(dir);
      const line = `lead changed the requirements in the plan; ${unit} uses the new version from here.`;
      expect(notices(next(dir)), unit).toContain(line);
      expect(notices(next(dir)), unit).not.toContain(line);
    }
  });

  // The road this is for: the lead is idle while the teams work. A team takes its Unit after the lead's last step,
  // then the lead says the change, and the agent runs the one step with no step of the lead's before it.
  test("a team that took its Unit after the lead's last step gets the lead's own change at once, is named, and hears it once", () => {
    const { home } = refundsTakenInClone();
    fetchRecords(home.dir);
    next(home.dir);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const words = "add refunds by store credit to the requirements and send it to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    expect(amendmentsOf(home, "checkout-ui")).toBe(1);
    fetchRecords(bob);
    const line = "lead changed the requirements in the plan; checkout-ui uses the new version from here.";
    expect(notices(next(bob))).toContain(line);
    expect(notices(next(bob))).not.toContain(line);
  });

  // A live run on Claude Code: the agent gave the lead's form the path of the lead's own copy, as it had just read it,
  // and was refused; it sent it again by the file's name. That path is the input.
  test("the lead's own copy named by its path, in full or from the project and with either slash, is that input; another path is refused and nothing is written", () => {
    const { home, record } = refundsTakenInClone();
    fetchRecords(home.dir);
    next(home.dir);
    const fromProject = ["aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")];
    const own: Array<[string, string]> = [
      [homeCopyOf(home), "# Requirements\n\nFR1 refunds, by store credit too.\n"],
      [fromProject.join("/"), "# Requirements\n\nFR1 refunds, by store credit or card.\n"],
      [fromProject.join("\\"), "# Requirements\n\nFR1 refunds, by store credit, card or cash.\n"],
    ];
    for (const [given, text] of own) {
      const words = `send this version of the requirements to the teams: ${text.split("\n")[2]}`;
      leadSays(home.dir, words);
      const sent = leadsOwnChange(home.dir, given, words, fileOf(home, text));
      expect(sent.status, `${given}: ${sent.out}`).toBe(0);
      expect(sent.json, given).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      expect(planText(home), given).toBe(text.trim());
    }
    const plan = planText(home);
    const sentSoFar = amendmentsOf(home, "refunds");
    const copy = readFileSync(homeCopyOf(home), "utf-8");
    // Another file of the project, a path outside it, and a team's copy of the same input.
    const elsewhere = [
      ["aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md"].join("/"),
      join(tempDir("outside"), "requirements.md"),
      join(record, ...REQUIREMENTS.split("/")),
      relative(home.dir, join(record, ...REQUIREMENTS.split("/"))),
    ];
    for (const given of elsewhere) {
      leadSays(home.dir, "send it to the teams");
      const refused = leadsOwnChange(home.dir, given, "send it to the teams", fileOf(home, "# Requirements\n\nFR1 nothing.\n"));
      expect(refused.status, given).not.toBe(0);
      const said = String(refused.json?.error ?? refused.out);
      expect(said, given).toStartWith(`${given} is not one of the files I can change for the teams (`);
      expect(said, given).toEndWith("), so nothing was changed.");
    }
    expect(planText(home)).toBe(plan);
    expect(amendmentsOf(home, "refunds")).toBe(sentSoFar);
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
  });

  test("with no team taking a Unit that reads it, the lead's own change goes on the plan and the line names nobody", () => {
    const { home } = refundsTakenInClone();
    expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
    const words = "put refunds by store credit in the requirements";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
    });
    expect(planText(home)).toBe(STORE_CREDIT.trim());
  });

  // The lead's own change reaches a Unit already done and merged: it is not rebuilt, and the lead decides what comes
  // of it, as for a change the lead approved.
  test("the lead's own change reaching a Unit already done and merged says it is not rebuilt, and to whom it goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const words = "put refunds by store credit in the requirements and send it to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true,
      input: REQUIREMENTS,
      notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. " +
        "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
        "Say if you want refunds sent back to alice, or built here. Say if you want the ones that were there back.",
    });
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
  });

  test("a change the plan and every team already have sends nothing and says so", () => {
    const { home } = refundsTakenInClone();
    receiptHere(home.dir);
    const rows = amendedRows(home.dir).length;
    const words = "send the requirements to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, readFileSync(homeCopyOf(home), "utf-8")));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
    expect(amendedRows(home.dir).length).toBe(rows);
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a team's proposal waiting when the lead changes the input keeps waiting, its copy kept, and its answer goes onto the lead's text", () => {
    const { home, alice, record } = proposed();
    const words = "call them the requirements for the checkout, and send that to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, "# Requirements for the checkout\n\nFR1 refunds.\n"));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    // Her copy stays the one she proposed while her change waits.
    fetchRecords(alice);
    next(alice);
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    // Her change still waits, and approving it puts it onto the lead's text.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe("# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n");
  });

  test("the lead's next step after their own change says and writes nothing more of it", () => {
    const { home } = refundsTakenInClone();
    receiptHere(home.dir);
    next(home.dir);
    const words = "send refunds by store credit to the teams";
    leadSays(home.dir, words);
    expect(leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT)).status).toBe(0);
    const rows = amendedRows(home.dir).length;
    const step = personsNext(home.dir, personsChat(LEAD_CHAT), LEAD_CHAT);
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 400)).not.toContain("requirements you changed");
    expect(amendmentsOf(home, "refunds")).toBe(1);
    expect(amendedRows(home.dir).length).toBe(rows);
  });

  test("with no word of the lead's behind it, the lead's own change is refused and nothing is written", () => {
    const { home } = refundsTakenInClone();
    const copy = readFileSync(homeCopyOf(home), "utf-8");
    const plan = planText(home);
    const refused = leadsOwnChange(home.dir, REQUIREMENTS, "store credit", fileOf(home, STORE_CREDIT));
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toStartWith("A change to the requirements is the person's own word: ask them first, then run this with their words.");
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
    expect(planText(home)).toBe(plan);
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a file name that is no shared input, or matches two, is refused naming the shared inputs, and nothing is written", () => {
    const { home } = refundsTakenInClone();
    const words = "change the notes for the teams";
    leadSays(home.dir, words);
    const none = leadsOwnChange(home.dir, "nosuch.md", words, fileOf(home, "notes\n"));
    expect(none.status).not.toBe(0);
    const said = String(none.json?.error ?? none.out);
    expect(said).toStartWith("nosuch.md is not one of the files I can change for the teams (");
    expect(said).toEndWith("), so nothing was changed.");
    for (const name of ["requirements.md", "unit-of-work.md", "contract-summary.md"]) expect(said).toContain(name);
    expect(said).not.toContain("unit-of-work-dependency.md");
    // Each name once, though two stages each have a traceability.json.
    expect(said.match(/traceability\.json/g)).toHaveLength(1);
    const two = leadsOwnChange(home.dir, "traceability.json", words, fileOf(home, "notes\n"));
    expect(two.status).not.toBe(0);
    const which = String(two.json?.error ?? two.out);
    expect(which).toStartWith("traceability.json could be ");
    expect(which).toContain("inception/requirements-analysis/traceability.json");
    expect(which).toContain("inception/units-generation/traceability.json");
    expect(which).toEndWith(", so nothing was changed. Say which one you mean.");
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a Unit name without an answer, or an answer without a Unit name, is refused with the usage, and nothing is written", () => {
    const { home } = proposed();
    leadSays(home.dir, "approve it");
    for (const args of [["refunds", "--input", REQUIREMENTS], ["--input", REQUIREMENTS, "--answer", "approve"]]) {
      const refused = run(UNIT, ["amend", ...args, "--person-words", "approve it"], home.dir, personsChat(LEAD_CHAT));
      expect(refused.status, args.join(" ")).not.toBe(0);
      expect(String(refused.json?.error ?? refused.out), args.join(" ")).toContain(
        "or unit amend --input <file> [--file <file with the lead's new text>] [--message <id>] (--request-file <file> | --person-words <text>) " +
          "for the lead's own change",
      );
    }
    const word = planWordAt(home, "refunds") as { answers?: unknown[]; amendments?: unknown[] } | undefined;
    expect([word?.answers ?? [], word?.amendments ?? []]).toEqual([[], []]);
  });

  test("the lead's copy written with CRLF sends the same text as one with LF", () => {
    const { home } = refundsTakenInClone();
    writeFileSync(homeCopyOf(home), STORE_CREDIT.replace(/\n/g, "\r\n"));
    const words = "send my edit of the requirements to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.changed).toBe(true);
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    leadSays(home.dir, "send it again");
    const again = leadsOwnChange(home.dir, REQUIREMENTS, "send it again", fileOf(home, STORE_CREDIT));
    expect(again.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
  });

  test("the lead's team step tells the agent the lead's own form for a change to a shared input", () => {
    const { home } = refundsTakenInClone();
    const note = String(next(home.dir).board_note);
    expect(note).toContain("when they ask to change a shared input themselves, or to send their change of one to the teams, run `");
    expect(note).toContain(" amend --input <file> [--file <file with their new text>] ");
    expect(note).toContain("(show them the text first when you wrote it)");
  });
});
