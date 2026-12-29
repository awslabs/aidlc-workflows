// covers: subcommand:aidlc-unit:amend, subcommand:aidlc-unit:propose, audit:SHARED_INPUT_AMENDED, function:latestCompletionBasesFromAudit, function:buildClaimNotes
//
// The lead's own change to a shared input, shown before it goes; an amended
// input's receipt standing in for its stage's; who hears a change to the
// contract summary; and a team's change the lead approved, on a plan whose
// Inception has its receipts. A team's proposal and the lead's answer to it
// are in t-unit-shared-input-change.test.ts.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents, shellArg } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { forgetMessage, readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { latestCompletionBasesFromAudit } from "../../dist/claude/.claude/tools/aidlc-validity.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import {
  fetchRecords,
  cleanupTeamBuild,
  cloneOf,
  codeHost,
  ENV,
  git,
  HOME_RECORD,
  makeHome,
  next,
  personsChat,
  type PlanHome,
  planWordAt,
  refundsTakenInClone,
  run,
  STATE,
  UNIT,
  UTILITY,
  takeIn,
  teammateWithLeadsWork,
  planFrom,
  sharePlan,
  finishInception,
  planRefOf,
  tempDir,
} from "../harness/team-build.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { REQUIREMENTS, notices, LEAD_CHAT, leadSays, leadsOwnChange, amendedRows, planText, receiptHere, homeCopyOf, STORE_CREDIT, amendmentsOf, fileOf } from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// The agent's own file tool writing `text` to `file` in the lead's chat, handed to the write hook after it as the
// host hands it: the edit row the lead's own form reads. Run as the host runs the hook and counted over every shard,
// so a clone with a shard of its own (a checkout that does not lead the work) gets its row too;
// recordArtifactWriteViaHook counts the fixture's one shard, which a clone never writes.
function agentWrites(dir: string, file: string, text: string): void {
  writeFileSync(file, text);
  const edits = (): number => readAuditShardEvents(dir).filter((row) => row.event === "ARTIFACT_UPDATED").length;
  const before = edits();
  const wrote = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "write-audit-log"], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...personsChat(LEAD_CHAT), CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir },
    input: JSON.stringify({ cwd: dir, session_id: LEAD_CHAT, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } }),
  });
  expect(wrote.status, `${wrote.stdout}${wrote.stderr}`).toBe(0);
  expect(edits(), `no edit row for ${file}`).toBe(before + 1);
}

// Messages and rows keep whole seconds: a step of a second and a little more puts what comes next in a later one.
const stepASecond = (): void => Bun.sleepSync(1100);

// When a message of the lead's was sent, as the store keeps it and the agent's step names it.
const sentAt = (dir: string, id: string): string => readMessage(dir, id)?.at ?? "";

// A message of the lead's kept as sent in `second`, a row's own stamp: a case that ties a message to a second sets
// the tie here, since two hooks on a loaded box can fall either side of one second of the clock however often a
// case tries. The store keeps its time before the prompt hook writes the turn row, so a second no later than that
// row's is one the hook could have kept.
function sentInSecond(dir: string, id: string, second: string): void {
  const record = join(dir, "aidlc", ".aidlc-engine", "sessions", "messages", `${id}.json`);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf-8")), at: second }));
  expect(sentAt(dir, id)).toBe(second);
}

// The same command again, as the Unit tool rebuilds it from the words it ran with (sameCommand): this tree's Unit
// command, each word quoted as a POSIX shell reads it, the project folder `run` adds last, then the message named.
const UNIT_TOOL = withCopyLaunchOptions("bun .claude/tools/aidlc-unit.ts");
const againOf = (dir: string, args: string[], message?: string): string =>
  [UNIT_TOOL, ...[...args, "--project-dir", dir].map(shellArg), ...(message === undefined ? [] : ["--message", shellArg(message)])].join(" ");

// The lead's line on a hold of their own change: how many lines the new text has against the text on the plan (`onPlan`
// null: the plan has none of it yet), what a yes does, for the Units that would hear it as the send line names them,
// then the file their next word sends, last and with no full stop so a click or a copy takes the path only. Only the
// first count says "line". A name ending in "s" takes the plural, as the send line's does.
const heldLine = (name: string, units: string, file: string, lines: number, onPlan: number | null): string => {
  const to = units === "" ? "" : `, for ${units}`;
  const has = `${lines} ${lines === 1 ? "line" : "lines"}`;
  return name.endsWith("s")
    ? `The new ${name} are written and not sent yet, so you can read them first: they have ${has}, and ` +
      (onPlan === null ? `there are none on the plan yet. Say yes and they go on the plan${to}` :
        `the ones on the plan have ${onPlan}. Say yes and they replace the ones on the plan${to}`) +
      `, or say what to change. They are in ${file}`
    : `The new ${name} is written and not sent yet, so you can read it first: it has ${has}, and ` +
      (onPlan === null ? `there is none on the plan yet. Say yes and it goes on the plan${to}` :
        `the one on the plan has ${onPlan}. Say yes and it replaces the one on the plan${to}`) +
      `, or say what to change. It is in ${file}`;
};

// The request file the team note names for the lead's own form (unitWordsArg), holding the lead's words as the agent
// writes them there: a hold keeps it for the same command again.
const AMEND_REQUEST = "aidlc/.aidlc-engine/request-text/unit-amend.txt";
function wordsInFile(dir: string, words: string): string[] {
  mkdirSync(join(dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
  writeFileSync(join(dir, ...AMEND_REQUEST.split("/")), `${words}\n`);
  return ["--request-file", AMEND_REQUEST];
}

describe("a change to a shared input", () => {
  // The lead's own change whose text the agent wrote since their last message waits for their next word, by the rule a
  // stage's gate keeps: a reply sent by the time what it shows was last written did not see it (answeredBeforeShownStep).
  // It was written since when the write hook's row on the lead's copy comes after their message, or when the file given
  // holds another text than their copy and that file's own time is at or after their message. The lead reads how long
  // the new text is against the one on the plan, and only their reply after it sends it.
  describe("the lead's own change, shown before it goes", () => {
    const LEAD_COPY = ["aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")].join("/");
    const UNIT_OF_WORK = "inception/units-generation/unit-of-work.md";
    const ASKED = "add refunds by store credit to the requirements and send it to the teams";
    const WAIVED = "add refunds by store credit to the requirements and send it to the teams, no need to show me";
    // The fixture's requirements and every text sent here are three lines long, unless a case says otherwise.
    const CHANGED = "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.";
    const BY_CARD = "# Requirements\n\nFR1 refunds, by store credit or card.\n";
    const WITHIN_30_DAYS = "# Requirements\n\nFR1 refunds, by store credit too, within 30 days.\n";
    const WHO_LEADS = "Your change to the requirements is the lead's word, and fixture's plan was not made here, so I have not written it. " +
      "Do you lead fixture from here?";
    const lead = personsChat(LEAD_CHAT);
    const copyIn = (dir: string, input = REQUIREMENTS): string => join(dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...input.split("/"));

    // A text the agent writes in a file of its own, in the folder the runs had it in, written now: after the lead's
    // message, or in its second, which a hold takes as after it. The line names it from the project folder.
    const ANSWER_TEXT = "aidlc/.aidlc-engine/answer-text";
    function draftOf(dir: string, name: string, text: string): string {
      mkdirSync(join(dir, ...ANSWER_TEXT.split("/")), { recursive: true });
      const file = join(dir, ...ANSWER_TEXT.split("/"), name);
      writeFileSync(file, text);
      return file;
    }

    // What each SHARED_INPUT_AMENDED row a send wrote after `from` keeps of the lead's word: one per finished stage
    // whose receipt names the input, so at least one where receiptHere made one.
    function expectSentRows(dir: string, from: number, kept: { words: string | null; id: string | null }): void {
      const added = amendedRows(dir).slice(from);
      expect(added.length).toBeGreaterThan(0);
      for (const row of added) {
        expect({ words: auditBlockField(row.block, "Person Words"), id: auditBlockField(row.block, "Message Id") }).toEqual(kept);
      }
    }

    // The step the agent is handed when it named a message from before the text and a later reply of the lead's came
    // after it: that reply and when it was sent, to name if it answered the send, and nothing for the lead. The
    // owner's frame (messageRetryStep) is pinned; the decision's own words inside it are the build's.
    function expectReplyNamed(said: string, dir: string, later: string, earlier: string): void {
      expect(said).toStartWith(`If their message ${later} (sent ${sentAt(dir, later)}) answered `);
      expect(said).toContain(" with --message <id>, without asking them again; otherwise show ");
      expect(said).toContain(` and end your turn; their next reply answers it. Nothing is recorded yet: their message ${earlier} came before `);
      expect(said).toEndWith(" was last written, so it does not answer it.");
      expect(said).not.toContain("not sent yet");
    }

    // The lead's word, then the agent's edit of their copy a second later, then its command with their words in the
    // request file: held, and nothing written but the agent's edit.
    function heldAfterTheirWord() {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const rows = amendedRows(home.dir).length;
      const first = leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const asked = ["amend", "--input", REQUIREMENTS, ...wordsInFile(home.dir, ASKED)];
      const held = run(UNIT, asked, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, asked) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
      expect(readFileSync(join(home.dir, ...AMEND_REQUEST.split("/")), "utf-8")).toBe(`${ASKED}\n`);
      return { home, first, asked };
    }

    test("the lead's copy the agent changed after their message is not sent yet: the lead hears where the new text is, and nothing is written", () => {
      heldAfterTheirWord();
    });

    // An agent can edit the lead's copy in place, then copy it into a folder of its own with its shell in the same
    // line as the command.
    test("the lead's copy the agent changed and copied to a file of its own, given in the same command, is held naming the lead's copy, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const own = join(home.dir, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
      const copied = (): void => {
        mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
        writeFileSync(own, readFileSync(homeCopyOf(home), "utf-8"));
      };
      copied();
      const plain = ["amend", "--input", REQUIREMENTS, ...wordsInFile(home.dir, ASKED)];
      const held = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, ...plain.slice(3)], home.dir, lead);
      expect(held.status, held.out).toBe(1);
      // The file the next word reads: the lead's copy, so the same command leaves the agent's own file off.
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, plain) });
      expect(planText(home)).toBe(plan);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      // What the agent's line ran around the command is made again with it; the same command reads none of it.
      copied();
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, plain, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    test("after a hold, a word the lead fixes by hand in the file the line names is what goes on their yes", () => {
      // The lead's copy named: their fix goes on the plan and stays in their copy.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, ASKED);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const own = join(home.dir, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
        mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
        writeFileSync(own, STORE_CREDIT);
        const plain = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
        const held = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", ASKED], home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, plain) });
        writeFileSync(homeCopyOf(home), WITHIN_30_DAYS);
        stepASecond();
        leadSays(home.dir, "yes, send it");
        const sent = run(UNIT, plain, home.dir, lead);
        expect(sent.status, sent.out).toBe(0);
        expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
        expect(planText(home)).toBe(WITHIN_30_DAYS.trim());
        expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(WITHIN_30_DAYS);
      }
      // A file of the agent's own whose text is not the lead's copy's: the line names it, by its full path outside the
      // project, the same command keeps it, and the fix in it goes, over the lead's copy as a send writes it.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, ASKED);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const draft = join(tempDir("lead-draft"), "requirements.md");
        writeFileSync(draft, BY_CARD);
        const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
        const held = run(UNIT, args, home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json).toEqual({ error: heldLine("requirements", "refunds", draft.replace(/\\/g, "/"), 3, 3), again: againOf(home.dir, args) });
        const fixed = "# Requirements\n\nFR1 refunds, by store credit or card, within 30 days.\n";
        writeFileSync(draft, fixed);
        stepASecond();
        leadSays(home.dir, "yes, send it");
        const sent = run(UNIT, args, home.dir, lead);
        expect(sent.status, sent.out).toBe(0);
        expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
        expect(planText(home)).toBe(fixed.trim());
        expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(fixed);
      }
    });

    test("the lead's yes after a hold runs the same command with the request file kept: their yes is on the record, and the plan gets the request's words", () => {
      const { home, first, asked } = heldAfterTheirWord();
      const rows = amendedRows(home.dir).length;
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      expect(yes).not.toBe(first);
      const sent = run(UNIT, asked, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
      const amended = ((planWordAt(home, "refunds") as { amendments?: Array<{ words?: string }> } | undefined)?.amendments ?? []);
      expect(amended.map((entry) => entry.words)).toEqual([ASKED]);
      // Spent once the command did its work, as after any step.
      expect(existsSync(join(home.dir, ...AMEND_REQUEST.split("/")))).toBe(false);
    });

    // An agent can name the lead's first message on its own. Either spelling of --message is the same flag to the
    // reader, so the same command drops both, or the run after the lead's yes would name the old one.
    test("the agent naming the lead's message from before the text: with no later reply, the lead's line and a command naming no message; with one, the agent is handed it, the lead is told nothing, and it sends", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const first = leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const named = (message: string[]) => run(UNIT, ["amend", "--input", REQUIREMENTS, ...message, "--person-words", ASKED], home.dir, lead);
      const spellings = [["--message", first], [`--message=${first}`]];
      for (const spelling of spellings) {
        const held = named(spelling);
        expect(held.status, held.out).toBe(1);
        expect(held.json, spelling.join(" ")).toEqual({
          error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
          again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
        });
      }
      stepASecond();
      const later = leadSays(home.dir, "Yes, send it.");
      for (const spelling of spellings) {
        const step = named(spelling);
        expect(step.status, step.out).toBe(1);
        expectReplyNamed(String(step.json?.error), home.dir, later, first);
        // The step alone: a command beside it would take the newest reply as the word, unread.
        expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      }
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      const rows = amendedRows(home.dir).length;
      const sent = named(["--message", later]);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: later });
    });

    test("a message of the lead's in the same second as the agent's edit did not see it: held", () => {
      const { home } = refundsTakenInClone();
      // The edit, then the message, kept as sent in the edit row's own second.
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const id = leadSays(home.dir, ASKED);
      const edit = readAuditShardEvents(home.dir).findLast((row) => row.event === "ARTIFACT_UPDATED");
      expect(edit, "no edit row for the lead's copy").toBeDefined();
      sentInSecond(home.dir, id, edit!.timestamp);
      const held = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
        again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
      });
    });

    test("in a checkout that does not lead the work, the lead is asked first whether they lead it, their yes says the change is held for them to read, and their reply after the text sends it", () => {
      // The lead's work in a checkout that did not make its plan.
      const { plan, carl: elsewhere } = teammateWithLeadsWork();
      const text = planText(plan);
      const first = leadSays(elsewhere, ASKED);
      stepASecond();
      agentWrites(elsewhere, copyIn(elsewhere), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      const asked = run(UNIT, args, elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const onYes = String(asked.json?.on_yes);
      expect(onYes).toContain("\"Yes, I lead it from here\" (I'll record that, show you where the work stands, then hold your change to the " +
        "requirements for you to read. From then on ");
      // The command after their yes names the message the change came in, so the yes is never taken as the word for the text.
      expect(onYes).toContain(`then \`${againOf(elsewhere, args, first)}\` in the same turn`);
      expect(planText(plan)).toBe(text);
      expect(amendmentsOf(plan, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(elsewhere, "Yes, I lead it from here");
      const here = run(UNIT, ["lead-here"], elsewhere, lead);
      expect(String(here.json?.notice), here.out).toBe("This checkout carries the work on as yours, the lead's, from here.");
      next(elsewhere, lead);
      // Their yes answered who leads, not the text: the agent is handed it to read, and the lead is told nothing.
      const step = run(UNIT, [...args, "--message", first], elsewhere, lead);
      expect(step.status, step.out).toBe(1);
      expectReplyNamed(String(step.json?.error), elsewhere, yes, first);
      // No command beside the step: run as given it would take "Yes, I lead it from here" as the word for the text.
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(planText(plan)).toBe(text);
      expect(amendmentsOf(plan, "refunds")).toBe(0);
      // The agent shows the text, and the lead's reply after it sends it.
      const word = leadSays(elsewhere, "Yes, send it.");
      const sent = run(UNIT, [...args, "--message", word], elsewhere, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(plan)).toBe(STORE_CREDIT.trim());
      expect(amendmentsOf(plan, "refunds")).toBe(1);
    });

    test("in a checkout that does not lead the work, a file the agent gave that only repeats the lead's copy is left out of the command after their yes, as on a hold", () => {
      const { carl: elsewhere } = teammateWithLeadsWork();
      const first = leadSays(elsewhere, ASKED);
      stepASecond();
      agentWrites(elsewhere, copyIn(elsewhere), STORE_CREDIT);
      const own = join(elsewhere, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
      mkdirSync(join(elsewhere, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
      writeFileSync(own, STORE_CREDIT);
      const asked = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", ASKED], elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const plain = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      expect(String(asked.json?.on_yes)).toContain(`then \`${againOf(elsewhere, plain, first)}\` in the same turn`);
    });

    test("the lead's own command at their terminal sends the text written since their last chat message, never held", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const held = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
        again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
      });
      // Their own terminal (commandAtPersonsTerminal) brings no message, as only the prompt hook keeps one, so a hold
      // there would hold again on every run.
      const terminal: NodeJS.ProcessEnv = { ...ENV, AIDLC_TEST_CONFIG_TTY: "1", TERM_PROGRAM: "", AIDLC_UNATTENDED: "0" };
      for (const key of Object.keys(terminal)) {
        if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) delete terminal[key];
      }
      for (const key of ["AIDLC_SKIP_HUMAN_PRESENCE_GUARD", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE"]) delete terminal[key];
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--person-words", "send my change to the teams"], home.dir, terminal);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    // A run nobody attends has no next word to wait for, as the rule's other users have it.
    test("with the presence check switched off, a change the agent wrote after the lead's message goes at once", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED], home.dir, { ...lead, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    test("the line on a hold, for one input and for several, names the Units that would hear it, or none", () => {
      const NEW_UNITS = "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n";
      const words = "say the unit of work and the requirements the new way, and send them to the teams";
      // One input for one Unit; then, with a second team's take, several Units, joined as the send line joins them.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, words);
        stepASecond();
        agentWrites(home.dir, copyIn(home.dir, UNIT_OF_WORK), NEW_UNITS);
        const one = leadsOwnChange(home.dir, UNIT_OF_WORK, words);
        expect(one.status, one.out).toBe(1);
        expect(one.json?.error).toBe("The new unit of work is written and not sent yet, so you can read it first: it has 3 lines, and the one on " +
          "the plan has 3. Say yes and it replaces the one on the plan, for refunds, or say what to change. It is in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/units-generation/unit-of-work.md");
        const bob = cloneOf(home.remote, "bob");
        expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const several = leadsOwnChange(home.dir, REQUIREMENTS, words);
        expect(several.status, several.out).toBe(1);
        expect(several.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 3 lines, and the " +
          "ones on the plan have 3. Say yes and they replace the ones on the plan, for refunds and checkout-ui, or say what to change. They are in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/requirements-analysis/requirements.md");
      }
      // With no team taking a Unit that reads them, no Units are named.
      {
        const { home } = refundsTakenInClone();
        expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
        leadSays(home.dir, words);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        agentWrites(home.dir, copyIn(home.dir, UNIT_OF_WORK), NEW_UNITS);
        const several = leadsOwnChange(home.dir, REQUIREMENTS, words);
        expect(several.status, several.out).toBe(1);
        expect(several.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 3 lines, and the " +
          "ones on the plan have 3. Say yes and they replace the ones on the plan, or say what to change. They are in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/requirements-analysis/requirements.md");
        const one = leadsOwnChange(home.dir, UNIT_OF_WORK, words);
        expect(one.status, one.out).toBe(1);
        expect(one.json?.error).toBe("The new unit of work is written and not sent yet, so you can read it first: it has 3 lines, and the one on " +
          "the plan has 3. Say yes and it replaces the one on the plan, or say what to change. It is in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/units-generation/unit-of-work.md");
      }
    });

    // One line is said as one, and an input the plan holds none of yet is one a yes puts there. No Unit holds a text
    // the plan never had, so that form names none.
    test("the line on a hold counts one line as one, and says when the plan has none of the input yet", () => {
      const { home } = refundsTakenInClone();
      const words = "put refunds by store credit in the requirements and start the traceability record, and send them to the teams";
      leadSays(home.dir, words);
      const short = draftOf(home.dir, "requirements.md", "FR1 refunds, by store credit too.\n");
      const one = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", short, "--person-words", words], home.dir, lead);
      expect(one.status, one.out).toBe(1);
      expect(one.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 1 line, and the ones " +
        "on the plan have 3. Say yes and they replace the ones on the plan, for refunds, or say what to change. They are in " +
        `${ANSWER_TEXT}/requirements.md`);
      const input = "inception/requirements-analysis/traceability.json";
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
      const record = draftOf(home.dir, "traceability.json", "{}\n");
      const none = run(UNIT, ["amend", "--input", input, "--file", record, "--person-words", words], home.dir, lead);
      expect(none.status, none.out).toBe(1);
      expect(none.json?.error).toBe("The new traceability.json is written and not sent yet, so you can read it first: it has 1 line, and there is " +
        `none on the plan yet. Say yes and it goes on the plan, or say what to change. It is in ${ANSWER_TEXT}/traceability.json`);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
    });

    // Lines are counted as a person reads them, the same way in both texts.
    test("the line on a hold counts a CRLF text as one with LF, a last line with no line break as a line, and an empty text as none", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      const texts: Array<[string, number]> = [
        ["# Requirements\r\n\r\nFR1 refunds, by store credit too.\r\nFR2 refunds within 30 days.\r\n", 4],
        ["# Requirements\n\nFR1 refunds, by store credit too.", 3],
        ["", 0],
      ];
      for (const [text, lines] of texts) {
        const draft = draftOf(home.dir, "requirements.md", text);
        const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
        const held = run(UNIT, args, home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json, JSON.stringify(text)).toEqual({
          error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, lines, 3), again: againOf(home.dir, args),
        });
      }
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // A text the agent wrote outside the record leaves no edit row; its file's own time says it was written after the
    // lead's message, so it waits as their copy would, and their copy stays as it was.
    test("a text the agent wrote in a file of its own after the lead's message, their copy untouched, is held naming that file and both lengths, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const copy = readFileSync(homeCopyOf(home), "utf-8");
      const rows = amendedRows(home.dir).length;
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
    });

    // The agent edited the lead's copy, then gave a note of its own with another text: the note is what a yes sends, so
    // the line names it and counts it.
    test("the lead's copy the agent changed after their message, then a file of its own with another text given in the command: held, naming that file and both lengths, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const note = draftOf(home.dir, "requirements-note.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const args = ["amend", "--input", REQUIREMENTS, "--file", note, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-note.md`, 4, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // The run this is for, in its lead's own words: one message asked for the change and its send; the agent edited
    // their copy six times, then gave a six-line note of its own as the text, and the note went over a 189-line text on
    // the plan unread. That run changed the contract summary; here the requirements carry its shape, the long text put
    // on the plan first by the lead's own form from their own edit of their copy, which goes at once.
    test("the run where a six-line note of the agent's went over a 189-line text: held and nothing written, with both lengths, and the lead's yes sends it saying both", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const LONG = `# Requirements\n\n${Array.from({ length: 187 }, (_, at) => `FR${at + 1} refunds, rule ${at + 1}.`).join("\n")}\n`;
      writeFileSync(homeCopyOf(home), LONG);
      leadSays(home.dir, "send my requirements to the teams");
      const long = leadsOwnChange(home.dir, REQUIREMENTS, "send my requirements to the teams");
      expect(long.json, long.out).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 189 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      const words = "Please change the contract summary: when too many requests come in, the API answers 429 with the code RETRY_LATER " +
        "and says when to try again. Send that to the teams.";
      leadSays(home.dir, words);
      let edited = LONG;
      for (let edit = 1; edit <= 6; edit++) {
        edited = `${edited}FR${187 + edit} too many requests, step ${edit}.\n`;
        agentWrites(home.dir, homeCopyOf(home), edited);
      }
      const NOTE = "# Too many requests\n\nWhen too many requests come in, the API answers 429.\nIts error code is RETRY_LATER.\n" +
        "The answer says when to try again.\nA client waits that long before it tries again.\n";
      const note = draftOf(home.dir, "requirements-retry-later.txt", NOTE);
      const args = ["amend", "--input", REQUIREMENTS, "--file", note, "--person-words", words];
      const rows = amendedRows(home.dir).length;
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-retry-later.txt`, 6, 189), again: againOf(home.dir, args),
      });
      expect(planText(home)).toBe(LONG.trim());
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(edited);
      expect(amendmentsOf(home, "refunds")).toBe(1);
      expect(amendedRows(home.dir).length).toBe(rows);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 6 lines, and the ones on the plan had 189. Say if you want the ones that were there back.",
      });
      expect(planText(home)).toBe(NOTE.trim());
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(NOTE);
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // The way back the send line names: the text that was there is at the plan's previous tip, read here as planText
    // reads the plan, and the agent sends it by the same command, which waits with its own two lengths and goes on the
    // lead's yes.
    test("the text that was there goes back by the same command: held with its own two lengths, then sent on the lead's yes", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const before = planText(home);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      expect(run(UNIT, args, home.dir, lead).status).toBe(1);
      stepASecond();
      leadSays(home.dir, "Yes, send it.");
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 4 lines, and the ones on the plan " +
        "had 3. Say if you want the ones that were there back.");
      const BACK = "send the requirements that were there back to the teams";
      leadSays(home.dir, BACK);
      const old = git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}~1:inputs/${REQUIREMENTS}`]);
      expect(old).toBe(before);
      const back = draftOf(home.dir, "requirements-back.md", `${old}\n`);
      const backArgs = ["amend", "--input", REQUIREMENTS, "--file", back, "--person-words", BACK];
      const held = run(UNIT, backArgs, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-back.md`, 3, 4), again: againOf(home.dir, backArgs),
      });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const restored = run(UNIT, backArgs, home.dir, lead);
      expect(restored.status, restored.out).toBe(0);
      expect(restored.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and " +
          "the ones on the plan had 4. Say if you want the ones that were there back.",
      });
      expect(planText(home)).toBe(before);
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // Their reply in the same second as the file's write is one they sent by the time it was written. The three stamps
    // are one second, the reply's turn row's own: the reply is kept as sent then, and the file is dated then with
    // utimesSync, so the tie does not hang on how fast the box runs.
    test("after a hold on a file of the agent's own, a reply in the same second as the file's write is held, and one after it sends it with that reply on the record", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const line = { error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) };
      expect(run(UNIT, args, home.dir, lead).json).toEqual(line);
      const tie = leadSays(home.dir, "Yes, send it.");
      const turn = readAuditShardEvents(home.dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Message Id") === tie);
      expect(turn, "no turn row for the reply").toBeDefined();
      sentInSecond(home.dir, tie, turn!.timestamp);
      const second = new Date(turn!.timestamp);
      utimesSync(draft, second, second);
      const tied = run(UNIT, args, home.dir, lead);
      expect(tied.status, tied.out).toBe(1);
      expect(tied.json).toEqual(line);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    test("after a hold, the change the lead asks for is made and held again with its new length, and their yes sends that", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      leadSays(home.dir, "Put the 30 days in too, on a line of its own");
      draftOf(home.dir, "requirements.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const again = run(UNIT, args, home.dir, lead);
      expect(again.status, again.out).toBe(1);
      expect(again.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 4, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 4 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // The step only the agent reads carries what it would show: the file, and how long it is against the plan's.
    test("the agent naming the lead's message from before a file of its own while a later reply came: it is handed that reply, with the file and both lengths to show, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const words = "add that reporting waits on refunds to the unit of work, and send it to the teams";
      const first = leadSays(home.dir, words);
      const draft = draftOf(home.dir, "unit-of-work.md", "# Units of work\n\nrefunds, checkout-ui, reporting.\nreporting waits on refunds.\n");
      stepASecond();
      const later = leadSays(home.dir, "and keep the names as they are");
      const step = run(UNIT, ["amend", "--input", UNIT_OF_WORK, "--file", draft, "--message", first, "--person-words", words], home.dir, lead);
      expect(step.status, step.out).toBe(1);
      const said = String(step.json?.error);
      expectReplyNamed(said, home.dir, later, first);
      expect(said).toContain(`otherwise show the new unit of work in ${ANSWER_TEXT}/unit-of-work.md (4 lines; the one on the plan has 3) and end your turn`);
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    test("in a checkout that does not lead the work, a file of the agent's own written after the lead's message: who leads is asked first, their yes says the change is held for them to read, and their reply after the file sends it", () => {
      const { plan, carl: elsewhere } = teammateWithLeadsWork();
      const text = planText(plan);
      const first = leadSays(elsewhere, ASKED);
      const draft = draftOf(elsewhere, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const asked = run(UNIT, args, elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const onYes = String(asked.json?.on_yes);
      expect(onYes).toContain("\"Yes, I lead it from here\" (I'll record that, show you where the work stands, then hold your change to the " +
        "requirements for you to read. From then on ");
      expect(onYes).toContain(`then \`${againOf(elsewhere, args, first)}\` in the same turn`);
      expect(planText(plan)).toBe(text);
      stepASecond();
      const yes = leadSays(elsewhere, "Yes, I lead it from here");
      expect(run(UNIT, ["lead-here"], elsewhere, lead).status).toBe(0);
      next(elsewhere, lead);
      const step = run(UNIT, [...args, "--message", first], elsewhere, lead);
      expect(step.status, step.out).toBe(1);
      expectReplyNamed(String(step.json?.error), elsewhere, yes, first);
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(planText(plan)).toBe(text);
      const word = leadSays(elsewhere, "Yes, send it.");
      const sent = run(UNIT, [...args, "--message", word], elsewhere, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(plan)).toBe(STORE_CREDIT.trim());
    });

    // An IDE's own terminal is not read as the lead's (commandAtPersonsTerminal), so a file they save after their
    // message reads as one the agent wrote: they meet the line once, and go on with a yes.
    test("a file the lead saved themselves after their message is held once, as one the agent wrote would be, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      leadSays(home.dir, "I'm putting my new requirements in new-requirements.md, send them to the teams once it's saved");
      const own = join(home.dir, "new-requirements.md");
      writeFileSync(own, STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", "send my new requirements to the teams"];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", "new-requirements.md", 3, 3), again: againOf(home.dir, args) });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A file system whose clock runs ahead of this computer's (a network drive, a Windows folder read from WSL) would
    // date a write after every yes, so the hold would come back each time; a time ahead of the command's own clock is
    // not read, and the change goes on the lead's word.
    test("a file of the agent's own dated ahead of this computer's clock is not taken as written after the lead's message: it goes on their word", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const ahead = new Date(Date.now() + 3_600_000);
      utimesSync(draft, ahead, ahead);
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    // A host that passes no text keeps the message with no words: it is still the message the word stands on, so the
    // rule holds, and their next reply sends it on that reply's words.
    test("a message of the lead's whose words the host did not pass on, before a file of the agent's own: held, and their next reply sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const blank = leadSays(home.dir, "");
      expect(blank).not.toBe("");
      expect(readMessage(home.dir, blank)?.words ?? null).toBeNull();
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // Before the plan is shared nothing goes to a team, and a yes would only meet the line that says so: no hold comes
    // before it.
    test("with the plan not shared yet, a text the agent wrote after the lead's message is not held: the lead hears the plan is not shared", () => {
      const home = makeHome({ repos: { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") } });
      expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
      const id = leadSays(home.dir, ASKED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      const unshared = run(UNIT, args, home.dir, lead);
      expect(unshared.status, unshared.out).toBe(1);
      expect(String(unshared.json?.error)).toStartWith("The plan of fixture is not shared yet, so your change to the requirements is not written.");
      expect(String(unshared.json?.error)).not.toContain("not sent yet");
      expect(unshared.json?.again).toBe(againOf(home.dir, args, id));
    });

    test("the lead's own text for a shared input their record does not hold yet, given as a file, goes at once", () => {
      const { home } = refundsTakenInClone();
      const input = "inception/requirements-analysis/traceability.json";
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
      const words = "send my traceability record to the teams";
      leadSays(home.dir, words);
      const sent = leadsOwnChange(home.dir, input, words, fileOf(home, "{}\n", "traceability.json"));
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input, notice: "The traceability.json is changed here and on the plan: it has 1 line, and there was none on the plan before.",
      });
      expect(readFileSync(copyIn(home.dir, input), "utf-8")).toBe("{}\n");
    });

    test("a text the agent wrote before the lead's message, which they saw, goes at once on their word", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = leadsOwnChange(home.dir, REQUIREMENTS, "Yes, send it.");
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A draft shown in an earlier turn and sent on the lead's yes in the next. Dated a minute back with utimesSync: one
    // written in the same second as their yes would read as written by the time they sent it.
    test("a draft the agent wrote in a file of its own before the lead's message, which they saw, goes at once on their word", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const before = new Date(Date.now() - 60_000);
      utimesSync(draft, before, before);
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", "Yes, send it."], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // An agent may have the help page and nothing else, so the page's own words are what runs: its placeholders filled in,
    // no argument added. The lead's words are on the record all the same, from the message they typed.
    test("the command as the help page prints it sends the lead's change to the team building with it", () => {
      const { home, alice, record } = refundsTakenInClone();
      const page = run(UTILITY, ["help"], home.dir);
      expect(page.status, page.out).toBe(0);
      const printed = page.stdout.split(/\r?\n/).find((line) => line.startsWith("  unit amend "))?.trim().split("  ")[0];
      const [, needed, optional] = /^unit (.+>) \[(.+)\]$/.exec(printed ?? "") ?? [];
      expect(needed, "the help page has no row for the lead's own change").toBeDefined();
      const filled = (part: string, value: string): string[] => [...part.slice(0, part.indexOf("<")).trim().split(" "), value];
      const plain = filled(needed, "requirements.md");
      // A build looks at the plan once a chat and at each new stage: fetchRecords brings what that look would.
      const teamsCopy = (): string => {
        fetchRecords(alice);
        next(alice);
        return readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8");
      };
      receiptHere(home.dir);

      // --file, with a text the agent wrote after the lead's message: they see it first, and their yes sends it.
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      const args = [...plain, ...filled(optional, draftOf(home.dir, "new-requirements.md", STORE_CREDIT))];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/new-requirements.md`, 3, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      let rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expect(teamsCopy()).toBe(STORE_CREDIT);

      // No --file, with the lead's own edit of their copy: it goes at once.
      writeFileSync(homeCopyOf(home), WITHIN_30_DAYS);
      const words = "I changed the requirements, send them to the teams";
      const own = leadSays(home.dir, words);
      rows = amendedRows(home.dir).length;
      const second = run(UNIT, plain, home.dir, lead);
      expect(second.status, second.out).toBe(0);
      expect(second.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words, id: own });
      expect(planText(home)).toBe(WITHIN_30_DAYS.trim());
      expect(teamsCopy()).toBe(WITHIN_30_DAYS);
    });

    // A file that holds the lead's copy's text, line endings aside, sends nothing they had not got at their message.
    test("a file the agent wrote after the lead's message that only repeats their copy, in CRLF too, is their copy: it goes at once", () => {
      const { home } = refundsTakenInClone();
      writeFileSync(homeCopyOf(home), STORE_CREDIT);
      const words = "I changed the requirements, send them to the teams";
      leadSays(home.dir, words);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT.replace(/\n/g, "\r\n"));
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", words], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    test("the lead's own hand edit of their copy, before or after their message, goes at once", () => {
      const { home } = refundsTakenInClone();
      writeFileSync(homeCopyOf(home), STORE_CREDIT);
      leadSays(home.dir, "I changed the requirements, send them to the teams");
      const before = leadsOwnChange(home.dir, REQUIREMENTS, "I changed the requirements, send them to the teams");
      expect(before.status, before.out).toBe(0);
      expect(before.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      leadSays(home.dir, "I'll fix the wording myself, then send it");
      stepASecond();
      writeFileSync(homeCopyOf(home), WITHIN_30_DAYS);
      const after = leadsOwnChange(home.dir, REQUIREMENTS, "I'll fix the wording myself, then send it");
      expect(after.status, after.out).toBe(0);
      expect(after.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(WITHIN_30_DAYS.trim());
    });

    test("with no message of the lead's kept, or one the store no longer keeps, the change goes at once", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      // A turn whose message was never kept (a host that kept none, a record from an older release).
      appendAuditEntry("HUMAN_TURN", { "Person Reply": ASKED }, home.dir);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      let rows = amendedRows(home.dir).length;
      const unkept = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(unkept.status, unkept.out).toBe(0);
      expect(unkept.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: null, id: null });
      // A message the store no longer keeps (it keeps a day).
      const words = "and by card too, send it";
      const id = leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), BY_CARD);
      forgetMessage(home.dir, id);
      rows = amendedRows(home.dir).length;
      const gone = leadsOwnChange(home.dir, REQUIREMENTS, words);
      expect(gone.status, gone.out).toBe(0);
      expect(gone.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(BY_CARD.trim());
      expectSentRows(home.dir, rows, { words: null, id: null });
    });

    test("a text the agent wrote after the lead's message that the plan already has sends nothing and says so", () => {
      const { home } = refundsTakenInClone();
      const words = "send the requirements to the teams";
      leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), readFileSync(homeCopyOf(home), "utf-8"));
      const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    test("with a text the agent wrote, no word of the lead's and a name that is no shared input are refused first, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const plan = planText(home);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const unasked = leadsOwnChange(home.dir, REQUIREMENTS, "store credit");
      expect(unasked.status, unasked.out).toBe(1);
      expect(String(unasked.json?.error)).toStartWith("A change to the requirements is the person's own word: ask them first, then run this with their words.");
      const words = "change the notes for the teams";
      leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), BY_CARD);
      const none = leadsOwnChange(home.dir, "nosuch.md", words);
      expect(none.status, none.out).toBe(1);
      const said = String(none.json?.error);
      expect(said).toStartWith("nosuch.md is not one of the files I can change for the teams (");
      expect(said).toEndWith("), so nothing was changed.");
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // Their words that they need not see the text lift nothing: the tool reads no meaning in them, and only their reply
    // after the text was written sends it, so they read the line once.
    test("the lead's \"no need to show me\" with their change: they read the line once, with both lengths, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, WAIVED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", WAIVED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A switch an agent adds to send the text unshown is a word the command does not take: its own refusal comes before
    // anything is read or written, and run without it, the change waits.
    test("a switch to send the text unshown is no word of the command: in either spelling it is refused with the usage and nothing is written, and without it the change is held", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const copy = readFileSync(homeCopyOf(home), "utf-8");
      const rows = amendedRows(home.dir).length;
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      for (const spelling of ["--over-unshown-text", "--over-unshown-text=true"]) {
        const refused = run(UNIT, [...args, spelling], home.dir, lead);
        expect(refused.status, refused.out).toBe(2);
        expect(refused.json?.error, spelling).toBe("unit amend does not take --over-unshown-text");
        expect(String(refused.json?.usage), spelling).toContain(
          "or unit amend --input <file> [--file <file with the lead's new text>] [--message <id>] (--request-file <file> | --person-words <text>) " +
            "for the lead's own change",
        );
      }
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
    });
  });
});

describe("an amended input's receipt", () => {
  test("SHARED_INPUT_AMENDED stands in for the stage's receipt, as a redefined stage's does", () => {
    const basis = (hash: string) => JSON.stringify({ schema: 3, graphContract: "g", projectType: null, inputs: [], outputs: [{ artifact: "requirements", producer: "requirements-analysis", required: true, instanceCount: 1, presentCount: 1, structureHash: hash, contentHash: hash }] });
    const block = (event: string, at: string, value: string) =>
      `## ${event}\n**Timestamp**: ${at}\n**Event**: ${event}\n**Stage**: requirements-analysis\n**Validation Basis**: ${value}\n\n---\n`;
    const audit = "# AI-DLC Audit Log\n\n" +
      "## WORKFLOW_STARTED\n**Timestamp**: 2026-10-18T00:00:00Z\n**Event**: WORKFLOW_STARTED\n\n---\n" +
      block("STAGE_COMPLETED", "2026-10-18T01:00:00Z", basis("a")) +
      block("SHARED_INPUT_AMENDED", "2026-10-18T02:00:00Z", basis("b"));
    expect(latestCompletionBasesFromAudit(audit).get("requirements-analysis")?.outputs[0].contentHash).toBe("b");
  });
});

// The lead's 08:19Z rule (RFC #2410: every team using the changed input hears
// it once; a team whose Unit does not take part in the changed contract is not
// using it): a change to the contract summary goes to the Units party to the
// contract it touches, read from the summary's own Contracts table.
describe("who hears a change to the contract summary", () => {
  const CONTRACTS = "inception/contract-design/contract-summary.md";
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    repos: [checkout-api]\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    repos: [checkout-web]\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    repos: [billing]\n    depends_on: []\n```\n";
  const summary = (refundSpec: string, uiSpec: string, rules = "Breaking changes are agreed by both teams.") =>
    "# Contract Summary\n\n## Contracts\n\n| # | Provider Unit | Consumer | Mechanism | Owner |\n| --- | --- | --- | --- | --- |\n" +
    "| 1 | refunds | reporting | REST | refunds |\n| 2 | checkout-ui | refunds | REST | checkout-ui |\n\n" +
    `### Contract 1: refunds to reporting\n\n\`\`\`yaml\n${refundSpec}\n\`\`\`\n\n` +
    `### Contract 2: checkout-ui to refunds\n\n\`\`\`yaml\n${uiSpec}\n\`\`\`\n\n## Contract ownership rules\n\n${rules}\n`;
  // Three teams, one Unit each, all taken; the summary was approved before they took.
  function threeTaken(first = summary("openapi: 3.0.0 # refunds", "openapi: 3.0.0 # ui")) {
    const hosts = { "checkout-api": codeHost("checkout-api"), "checkout-web": codeHost("checkout-web"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, dependencies: UNITS });
    const record = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    mkdirSync(join(record, "inception", "contract-design"), { recursive: true });
    writeFileSync(join(record, ...CONTRACTS.split("/")), first);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    for (const [unit, person, team] of [["refunds", "alice", "payments"], ["checkout-ui", "bob", "web"], ["reporting", "dana", "data"]]) {
      const took = takeIn(team, [unit, ...planFrom(plan)], cloneOf(home.remote, person));
      expect(took.status, took.out).toBe(0);
    }
    fetchRecords(home.dir);
    return { home: plan, record };
  }
  const amendments = (home: PlanHome, unit: string) =>
    ((planWordAt(home, unit) as { amendments?: unknown[] } | undefined)?.amendments ?? []).length;
  const approveContracts = (home: { dir: string }) =>
    appendAuditEntry("GATE_APPROVED", { Stage: "contract-design", "User Input": "Approve" }, home.dir);

  test("a change to one contract reaches the Units party to it, and no other team", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), summary("openapi: 3.0.0 # refunds", "openapi: 3.1.0 # ui, with totals"));
    approveContracts(home);
    const step = next(home.dir);
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 400)).toContain(
      "The contract summary you changed is on the plan now, for refunds and checkout-ui.",
    );
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });

  test("a change no contract's heading ties reaches every team using it", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), summary("openapi: 3.0.0 # refunds", "openapi: 3.0.0 # ui", "Breaking changes need a new version."));
    approveContracts(home);
    next(home.dir);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 1]);
  });

  test("a summary with no Contracts table keeps the per-file rule: every team using it hears", () => {
    const plain = (spec: string) => `# Contract Summary\n\n### checkout-ui to refunds\n\n${spec}\n`;
    const { home, record } = threeTaken(plain("version 1"));
    writeFileSync(join(record, ...CONTRACTS.split("/")), plain("version 2"));
    approveContracts(home);
    next(home.dir);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 1]);
  });

  // The lead's own change: who hears is read against the text each Unit holds, never the lead's own file, which may
  // already hold the change.
  const withTotals = () => summary("openapi: 3.0.0 # refunds", "openapi: 3.1.0 # ui, with totals");
  // Each summary here is 24 lines long, so the plan's text before the send is too.
  const onBoth = "The contract summary is changed here and on the plan, for refunds and checkout-ui: it has 24 lines, and the one on the plan had 24. Say if you want the one that was there back.";

  test("a contract summary change already in the lead's file still reaches the Units party to the changed contract, and once", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), withTotals());
    leadSays(home.dir, "send my change to the ui contract to the teams");
    const sent = leadsOwnChange(home.dir, "contract-summary.md", "send my change to the ui contract");
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: true, input: CONTRACTS, notice: onBoth });
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
    // Sent again: the plan and both teams already have it, so nothing is written.
    const rows = amendedRows(home.dir).length;
    leadSays(home.dir, "send it again");
    const again = leadsOwnChange(home.dir, "contract-summary.md", "send it again");
    expect(again.json).toEqual({ changed: false, input: CONTRACTS, notice: "The contract summary is as the plan has it, so there is no change to send." });
    expect(amendedRows(home.dir).length).toBe(rows);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });

  test("after a share put the lead's changed contract summary on the plan, the lead's send reaches the Units party to the changed contract, and no other team, in one line", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), withTotals());
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:inputs/${CONTRACTS}`])).toBe(withTotals().trim());
    leadSays(home.dir, "now send that to the teams");
    const sent = leadsOwnChange(home.dir, "contract-summary.md", "now send that to the teams");
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: true, input: CONTRACTS, notice: onBoth });
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });
});

// A change the lead approved is one the lead decided: the plan's write comes
// before the receipt the answer renews, so the plan and a take keep the
// stage's gate time for it, with nothing said as changed.
describe("a team's change the lead approved, on a plan whose Inception has its receipts", () => {
  test("goes on the plan under its stage's gate time; a share after it keeps that, and a take says nothing of a change", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
    const lead = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], lead.dir).status).toBe(0);
    const gates = finishInception(lead.dir);
    git(lead.dir, ["add", "-A"]);
    git(lead.dir, ["commit", "-q", "-m", "teams"]);
    git(lead.dir, ["push", "-q", "origin", "main"]);
    const home = sharePlan(lead);
    const alice = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) git(alice, ["clone", "-q", host, join(alice, name)]);
    expect(takeIn("payments", ["refunds", ...planFrom(home)], alice).status).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too.\n";
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), theirs);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    const planNow = () => JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as
      { inputs: Array<{ path: string; fingerprint: string; approved?: string }>; [key: string]: unknown };
    const amended = planNow().inputs.find((input) => input.path === REQUIREMENTS);
    expect(amended?.approved).toBe(gates["requirements-analysis"]);
    expect("changed_since_approval" in planNow()).toBe(false);
    // The share after it writes the same for that file, and lists nothing as changed.
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(planNow().inputs.find((input) => input.path === REQUIREMENTS)).toEqual(amended);
    expect("changed_since_approval" in planNow()).toBe(false);
    const bob = cloneOf(home.remote, "bob");
    const took = takeIn("web", ["checkout-ui", ...planFrom(home)], bob);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("from what the lead approved. lead last changed the plan on ");
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const taken = readFileSync(join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!, "approved-inputs.md"), "utf-8");
    expect(taken).toContain(`- requirements-analysis approved by the lead ${gates["requirements-analysis"]}`);
    // A stage that only read the changed file keeps its own gate's time.
    expect(taken).toContain(`- units-generation approved by the lead ${gates["units-generation"]}`);
    expect(taken).toContain("These files are the lead's: approved there, read here.");
    expect(taken).toContain(`| ${REQUIREMENTS} | sha256:`);
  });

  // The lead's own change keeps the plan as a team's change the lead approved keeps it: the lead's copy is already
  // edited when they send it, and the stage's gate time stays with it.
  test("the lead's own edit of their copy, sent with no file given, keeps its stage's gate time, a take after it says nothing of a change, and no redo is asked", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
    const lead = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], lead.dir).status).toBe(0);
    const gates = finishInception(lead.dir);
    git(lead.dir, ["add", "-A"]);
    git(lead.dir, ["commit", "-q", "-m", "teams"]);
    git(lead.dir, ["push", "-q", "origin", "main"]);
    const home = sharePlan(lead);
    const alice = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) git(alice, ["clone", "-q", host, join(alice, name)]);
    expect(takeIn("payments", ["refunds", ...planFrom(home)], alice).status).toBe(0);
    fetchRecords(home.dir);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, by store credit too.\n");
    const words = "I changed the requirements, send them to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    const planNow = () => JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as
      { inputs: Array<{ path: string; fingerprint: string; approved?: string }>; [key: string]: unknown };
    const amended = planNow().inputs.find((input) => input.path === REQUIREMENTS);
    expect(amended?.approved).toBe(gates["requirements-analysis"]);
    expect("changed_since_approval" in planNow()).toBe(false);
    // The share after it writes the same for that file, and lists nothing as changed.
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(planNow().inputs.find((input) => input.path === REQUIREMENTS)).toEqual(amended);
    expect("changed_since_approval" in planNow()).toBe(false);
    const bob = cloneOf(home.remote, "bob");
    const took = takeIn("web", ["checkout-ui", ...planFrom(home)], bob);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("from what the lead approved. lead last changed the plan on ");
    expect(String(took.json?.notice)).not.toContain("as the lead changed");
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const taken = readFileSync(join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!, "approved-inputs.md"), "utf-8");
    expect(taken).toContain(`- requirements-analysis approved by the lead ${gates["requirements-analysis"]}`);
    // The lead is not asked to redo Requirements Analysis for the edit they sent.
    expect(JSON.stringify(next(home.dir))).not.toContain("requirements.md changed after Requirements Analysis finished");
  });
});
