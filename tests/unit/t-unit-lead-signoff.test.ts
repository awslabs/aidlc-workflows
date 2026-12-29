// covers: subcommand:aidlc-unit:sign-off, subcommand:aidlc-unit:amend, subcommand:aidlc-unit:turned-down, subcommand:aidlc-unit:send-back
//
// The lead's sign-off and a team's proposed change on a Unit built on the workspace's own repository (#2410), by
// teams: each is asked of the lead once, on the board and past the Unit stages a move kept, while a stage of the
// work is left, and the answer counts; after the work's last stage the end says a merged Unit waits, and the lead
// signs it off in their own words. The lead's word on a Unit is their latest message in the chat, whichever question
// was on screen, and on work that has ended their latest message with words kept since the finish. The Unit's push
// and the rest of its flow are in t-unit-push-own-repo.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { auditBlockField, getField, nextInScopeStage, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { AIDLC_SRC, fixtureIntentId8, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import { builtHere, oneRepoTeams } from "../harness/own-repo-teams.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import * as unitTool from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { claimPayload, cleanupTeamBuild, cloneOf, commitOnHost, ENV, git, hook, type makeHome, mergeOnHost, next, ORCH, personsChat, run, stateOf, takeIn, tempDir, UNIT, UTILITY } from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

describe("a Unit on the workspace's own repository", () => {
  // The lead's sign-off, on: their message through Claude Code's prompt hook, their pick in its question box through
  // the hook after AskUserQuestion, and the sign-off they ask for later in their own words.
  const signOffOn = (home: ReturnType<typeof makeHome>): void => {
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
  };
  const says = (dir: string, session: string, words: string): string => {
    const said = hook(dir, personsChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
    expect(said.status, said.out).toBe(0);
    return /--message (\w+)/.exec(said.out)?.[1] ?? "";
  };
  const picks = (dir: string, session: string, ask: Record<string, unknown>, label: string): void => {
    const questions = [{
      question: String(ask.question), header: "Sign-off", multiSelect: false,
      options: ((ask.choices ?? []) as Array<{ label: string; detail?: string }>).map((choice) => ({ label: choice.label, description: choice.detail ?? "" })),
    }];
    const r = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
      cwd: dir, encoding: "utf-8", env: { ...personsChat(session), CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir },
      input: JSON.stringify({
        cwd: dir, session_id: session, hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
        tool_input: { questions }, tool_response: { questions, answers: { [String(ask.question)]: label } },
      }),
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  };
  const notNow = (dir: string, session: string, ask: Record<string, unknown>, how: "typed" | "picked"): void => {
    if (how === "picked") picks(dir, session, ask, "Not now");
    else says(dir, session, "Not now");
  };
  const signsOffLater = (dir: string, session: string, words: string): ReturnType<typeof run> => {
    says(dir, session, words);
    mkdirSync(join(dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
    writeFileSync(join(dir, "aidlc", ".aidlc-engine", "request-text", "unit-sign-off-refunds.txt"), `${words}\n`);
    return run(UNIT, ["sign-off", "refunds", "--request-file", "aidlc/.aidlc-engine/request-text/unit-sign-off-refunds.txt"], dir, personsChat(session));
  };
  const SIGN_OFF = "refunds came back from alice: the repo merged. Sign it off?";
  const SIGN_OFF_UNMERGED = "refunds came back from alice: the repo not merged yet. Sign it off?";
  const SIGN_OFF_OFFER = "refunds came back from alice. Sign it off?";
  // The question where a push changed what the lead signed off: why it comes once more.
  const changedSince = (question: string): string => question.replace(" Sign it off?", " refunds has changed since you signed it off, so I'm asking again. Sign it off?");
  const COUNTS_NOW = " refunds changed after I asked you, so your sign-off counts for what is there now.";
  const WAITS_ROW = "- refunds, payments space: built by alice, the repo merged, waiting for your sign-off";
  const SIGNED_OFF = "Signed off refunds; every repo it changed has merged, so it is done.";
  const SIGNED_OFF_UNMERGED = "Signed off refunds; it counts as done once every repo it changed has merged.";
  const offersOf = (d: Record<string, unknown>): string[] => ((d.offers ?? []) as Array<{ question: string }>).map((offer) => offer.question);
  const noticesOf = (d: Record<string, unknown>): string => ((d.change_notices ?? []) as string[]).join(" ");
  const shown = (d: Record<string, unknown>): string => JSON.stringify(d).slice(0, 1500);
  // refunds built by alice and pushed; checkout-ui taken by bea where the lead moves on past the Unit stages.
  const refundsPushed = (home: ReturnType<typeof makeHome>, takenToo = false): string => {
    const alice = cloneOf(home.remote, "alice");
    builtHere(alice, "refunds", "refunds.ts");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    if (takenToo) builtHere(cloneOf(home.remote, "bea"), "checkout-ui", "checkout.ts", "web");
    return alice;
  };
  const movesOnPast = (home: ReturnType<typeof makeHome>, session: string): Record<string, unknown> => {
    says(home.dir, session, "Move main on to Build and Test now; the teams keep building their Units.");
    return next(home.dir, personsChat(session), ["--stage", "build-and-test"]);
  };

  // Past the Unit stages a move kept, the step that records a team's merge puts the sign-off question once; its
  // answer counts, and Build and Test runs.
  for (const answer of ["Not now", "Sign it off"] as const) {
    test(`with the lead's sign-off on, past the kept Unit stages the step that records a merge asks it once: ${answer}`, () => {
      const home = oneRepoTeams();
      signOffOn(home);
      refundsPushed(home, true);
      const session = `t-unit-own-repo-signoff-past-${answer === "Not now" ? "no" : "yes"}`;
      const lead = personsChat(session);
      movesOnPast(home, session);
      mergeOnHost(home.remote, "refunds", "merge");
      says(home.dir, session, "carry on");
      const ask = next(home.dir, lead);
      expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", SIGN_OFF]);
      expect(noticesOf(ask)).toContain("the repo merged refunds. Written on the plan.");
      expect((ask.choices as Array<{ label: string; detail?: string }>).map((choice) => [choice.label, choice.detail])).toEqual([
        ["Sign it off", "Every repo it changed has merged, so it is done."], ["Not now", "It waits for your sign-off."],
      ]);
      picks(home.dir, session, ask, answer);
      if (answer === "Sign it off") expect(String(signsOffLater(home.dir, session, "Sign it off").json?.notice)).toBe(SIGNED_OFF);
      for (let i = 0; i < 2; i++) {
        says(home.dir, session, "carry on");
        const step = next(home.dir, lead);
        expect([step.kind, step.stage], shown(step)).toEqual(["run-stage", "build-and-test"]);
        if (answer === "Sign it off" && i === 0) {
          expect(noticesOf(step)).toContain("refunds is merged in the repo. Written on the plan.");
          expect(noticesOf(step)).toContain("Build and Test runs on this checkout as it is, without refunds.");
        }
      }
      expect(run(UTILITY, ["status"], home.dir, lead).out).toContain(answer === "Not now" ? WAITS_ROW : "- refunds, payments space: built by alice, done");
      // A new chat: nothing asked again.
      const later = `${session}-later`;
      says(home.dir, later, "/aidlc");
      const resumed = next(home.dir, personsChat(later));
      expect([resumed.kind, resumed.stage], shown(resumed)).toEqual(["run-stage", "build-and-test"]);
      if (answer === "Sign it off") return;
      // The sign-off later, in their own words: recorded, and the next step says the merge.
      expect(String(signsOffLater(home.dir, later, "sign off refunds now").json?.notice)).toBe(SIGNED_OFF);
      const signed = next(home.dir, personsChat(later));
      expect([signed.kind, signed.stage], shown(signed)).toEqual(["run-stage", "build-and-test"]);
      expect(noticesOf(signed)).toContain("refunds is merged in the repo. Written on the plan.");
      expect(run(UTILITY, ["status"], home.dir, lead).out).toContain("- refunds, payments space: built by alice, done");
    });
  }

  // At the work's end a merged Unit that waits for the lead's sign-off is not landing: the end says it waits.
  test("at the work's end past the kept stages, a merged Unit that waits for the lead's sign-off is said as waiting, then the finished line once signed off", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    const session = "t-unit-own-repo-signoff-end";
    const lead = personsChat(session);
    const path = seededStateFile(home.dir);
    const record = readFileSync(path, "utf-8");
    const rest: string[] = [];
    for (let at = nextInScopeStage("ci-pipeline", "feature", record); at !== null; at = nextInScopeStage(at.slug, "feature", record)) rest.push(at.slug);
    writeFileSync(path, record.replace("\n## Current Status", `\n### OPERATION PHASE\n${rest.map((slug) => `- [ ] ${slug} — EXECUTE\n`).join("")}\n## Current Status`));
    let step = movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    let asked = 0;
    for (let left = 25; left > 0 && step.kind !== "done"; left--) {
      if (step.ask_type === "unit-signoff") {
        asked++;
        picks(home.dir, session, step, "Not now");
      } else if (step.kind === "run-stage") {
        for (const result of ["awaiting-approval", "approved"]) {
          const reported = run(ORCH, ["report", "--stage", String(step.stage), "--result", result, ...(result === "approved" ? ["--user-input", "Approve"] : [])], home.dir, lead);
          expect(reported.status, reported.out).toBe(0);
        }
      }
      says(home.dir, session, "carry on");
      step = next(home.dir, lead);
    }
    expect(asked).toBe(1);
    expect([step.kind, step.narration], shown(step)).toEqual(["done", "refunds waits for your sign-off."]);
    expect([next(home.dir, lead).kind, next(home.dir, lead).narration]).toEqual(["done", "refunds waits for your sign-off."]);
    expect(String(signsOffLater(home.dir, session, "sign off refunds").json?.notice)).toBe(SIGNED_OFF);
    const signed = next(home.dir, lead);
    expect([signed.kind, signed.narration], shown(signed)).toEqual(["done", "That is everything on the plan. Your work is finished and written up."]);
    expect(noticesOf(signed)).toContain("refunds is merged in the repo. Written on the plan.");
  });

  // The work run to its end past the kept stages in the chat `session`, the lead typing a line there after each
  // approval, the last one too: that approval ends the work and writes its finish row, so the line is kept beside the
  // record and is no turn on it. Then refunds merges on the host.
  const endedPastKeptStages = (session: string): ReturnType<typeof makeHome> => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    const lead = personsChat(session);
    const path = seededStateFile(home.dir);
    const record = readFileSync(path, "utf-8");
    const rest: string[] = [];
    for (let at = nextInScopeStage("ci-pipeline", "feature", record); at !== null; at = nextInScopeStage(at.slug, "feature", record)) rest.push(at.slug);
    writeFileSync(path, record.replace("\n## Current Status", `\n### OPERATION PHASE\n${rest.map((slug) => `- [ ] ${slug} — EXECUTE\n`).join("")}\n## Current Status`));
    let step = movesOnPast(home, session);
    for (let left = 25; left > 0 && step.kind !== "done"; left--) {
      if (step.kind === "run-stage") {
        for (const result of ["awaiting-approval", "approved"]) {
          const reported = run(ORCH, ["report", "--stage", String(step.stage), "--result", result, ...(result === "approved" ? ["--user-input", "Approve"] : [])], home.dir, lead);
          expect(reported.status, reported.out).toBe(0);
        }
      }
      says(home.dir, session, "carry on");
      step = next(home.dir, lead);
    }
    expect([step.kind, step.narration], shown(step)).toEqual(["done", "Still open on main, and landing as they finish: refunds (payments)."]);
    mergeOnHost(home.remote, "refunds", "merge");
    return home;
  };

  // Once the work has ended past the kept stages, a team's merge is recorded at the end's step, which says it waits for
  // the lead's sign-off; the lead signs it off in their own words, and no question is put.
  test("after the work's end past the kept stages, a team's merge: every /aidlc gets the end saying it waits for your sign-off, no question, and the lead's sign-off in their words goes through", () => {
    const session = "t-unit-own-repo-signoff-after-end";
    const home = endedPastKeptStages(session);
    const lead = personsChat(session);
    // Twice in the same chat, then in a new chat.
    for (const [i, chat] of [session, session, `${session}-new`].entries()) {
      says(home.dir, chat, "/aidlc");
      const end = next(home.dir, personsChat(chat));
      expect([end.kind, end.ask_type ?? null, end.narration], shown(end)).toEqual(["done", null, "refunds waits for your sign-off."]);
      if (i === 0) expect(noticesOf(end)).toContain("the repo merged refunds. Written on the plan.");
    }
    const said = signsOffLater(home.dir, session, "sign off refunds");
    expect(String(said.json?.notice), said.out).toBe(SIGNED_OFF);
    expect(wordOf(home, "refunds").signoff).toMatchObject({ words: "sign off refunds" });
    const signed = next(home.dir, lead);
    expect([signed.kind, signed.narration], shown(signed)).toEqual(["done", "That is everything on the plan. Your work is finished and written up."]);
  });

  // On work that has ended the hook keeps the lead's messages beside the record and writes no turn: the lead's word is
  // their latest message with words kept since the finish. The id of the one message of this chat kept with `words`
  // that no turn names.
  const keptAs = (dir: string, session: string, words: string): string => {
    const onTheRecord = new Set(readAuditShardEvents(dir).filter((row) => row.event === "HUMAN_TURN").map((row) => auditBlockField(row.block, "Message Id")));
    const kept = listMessages(dir).filter((message) => message.session === session && String(message.text) === words && !onTheRecord.has(message.id));
    expect(kept.map((message) => message.id), words).toHaveLength(1);
    return kept[0].id;
  };
  const NO_WORD_YET = "The sign-off is the person's own word: ask them first, then run this with their words. The person has " +
    "not answered yet: end your turn; their next reply answers it.";

  test("after the work's end, in the chat that finished it, the lead's sign-off typed after a line there: its row names the sign-off, never the line", () => {
    const session = "t-unit-own-repo-word-after-end-same";
    const home = endedPastKeptStages(session);
    says(home.dir, session, "/aidlc");
    next(home.dir, personsChat(session));
    const said = signsOffLater(home.dir, session, "sign off refunds");
    expect(String(said.json?.notice), said.out).toBe(SIGNED_OFF);
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([keptAs(home.dir, session, "sign off refunds"), "sign off refunds"]);
  });

  test("after the work's end, in the chat that finished it, nothing typed after the line there: the sign-off goes and its row names that line", () => {
    const session = "t-unit-own-repo-word-after-end-line";
    const home = endedPastKeptStages(session);
    const alone = run(UNIT, ["sign-off", "refunds"], home.dir, personsChat(session));
    expect(alone.status, alone.out).toBe(0);
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([keptAs(home.dir, session, "carry on"), "carry on"]);
  });

  test("after the work's end, in a new chat, the lead's sign-off in their own words: its row names that message", () => {
    const session = "t-unit-own-repo-word-after-end-new";
    const home = endedPastKeptStages(session);
    const chat = `${session}-new`;
    says(home.dir, chat, "/aidlc");
    next(home.dir, personsChat(chat));
    const said = signsOffLater(home.dir, chat, "sign off refunds");
    expect(String(said.json?.notice), said.out).toBe(SIGNED_OFF);
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([keptAs(home.dir, chat, "sign off refunds"), "sign off refunds"]);
  });

  test("after the work's end, in a new chat with nothing typed the sign-off is refused as before; run with --message it names that message, never a later one", () => {
    const session = "t-unit-own-repo-word-after-end-named";
    const home = endedPastKeptStages(session);
    const alone = run(UNIT, ["sign-off", "refunds"], home.dir, personsChat(`${session}-new`));
    expect([alone.status, alone.json?.error], alone.out).toEqual([1, NO_WORD_YET]);
    const first = says(home.dir, session, "I will sign refunds off");
    says(home.dir, session, "and something else entirely");
    const r = run(UNIT, ["sign-off", "refunds", "--message", first], home.dir, personsChat(session));
    expect(r.status, r.out).toBe(0);
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([first, "I will sign refunds off"]);
  });

  // On a Unit stage the answer to the question ends it: the board after it, and its offer once in a later chat.
  for (const how of ["typed", "picked"] as const) {
    test(`on a Unit stage, Not now ${how} to the sign-off question: the same chat's board shows the row and no sign-off offer, and a new chat offers it once`, () => {
      const home = oneRepoTeams();
      signOffOn(home);
      refundsPushed(home);
      mergeOnHost(home.remote, "refunds", "merge");
      const session = `t-unit-own-repo-signoff-board-${how}`;
      says(home.dir, session, "/aidlc");
      const ask = next(home.dir, personsChat(session));
      expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", SIGN_OFF]);
      expect(noticesOf(ask)).toContain("the repo merged refunds. Written on the plan.");
      notNow(home.dir, session, ask, how);
      for (let i = 0; i < 2; i++) {
        const board = next(home.dir, personsChat(session));
        expect(board.kind, shown(board)).toBe("print");
        expect(String(board.narration)).toContain(WAITS_ROW);
        expect(offersOf(board)).not.toContain(SIGN_OFF_OFFER);
      }
      const later = `${session}-later`;
      says(home.dir, later, "/aidlc");
      const first = next(home.dir, personsChat(later), [], ORCH, { lookAgain: false });
      expect([first.kind, offersOf(first).filter((offer) => offer === SIGN_OFF_OFFER)], shown(first)).toEqual(["print", [SIGN_OFF_OFFER]]);
      const second = next(home.dir, personsChat(later));
      expect([second.kind, offersOf(second)], shown(second)).toEqual(["print", []]);
    });
  }

  // A result the lead turned down is not asked about; its new result is, once.
  test("on a Unit stage, a result turned down after Not now is not asked about, and the new result is asked once", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home);
    const session = "t-unit-own-repo-signoff-turned-down";
    const lead = personsChat(session);
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, lead);
    expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", SIGN_OFF_UNMERGED]);
    notNow(home.dir, session, ask, "typed");
    says(home.dir, session, "turn refunds down, the totals are wrong");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", ".", "--person-words", "turn refunds down, the totals are wrong"], home.dir, lead).status).toBe(0);
    for (let i = 0; i < 2; i++) {
      const board = next(home.dir, lead);
      expect(board.kind, shown(board)).toBe("print");
      expect(String(board.narration)).toContain("- refunds, payments space: turned down in ., back with alice");
      expect(JSON.stringify(board)).not.toContain("Sign it off?");
    }
    next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
    writeFileSync(join(alice, "src", "refunds.ts"), 'export const built = "refunds, again";\n');
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const again = next(home.dir, lead);
    expect([again.ask_type, again.question], shown(again)).toEqual(["unit-signoff", SIGN_OFF_UNMERGED]);
  });

  // The mark is per result: a send-back's new result, merged, is asked about once again.
  test("past the kept stages, after Not now and a send-back from Build and Test, the new result's merge is asked about once again", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home, true);
    const session = "t-unit-own-repo-signoff-send-back";
    const lead = personsChat(session);
    movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const ask = next(home.dir, lead);
    expect(ask.question, shown(ask)).toBe(SIGN_OFF);
    picks(home.dir, session, ask, "Not now");
    says(home.dir, session, "send refunds back, the refund total is off by one");
    expect(run(UNIT, ["send-back", "refunds", "--person-words", "send refunds back, the refund total is off by one"], home.dir, lead).status).toBe(0);
    next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
    writeFileSync(join(alice, "src", "refunds.ts"), 'export const built = "refunds, again";\n');
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const again = next(home.dir, lead);
    expect([again.ask_type, again.question], shown(again)).toEqual(["unit-signoff", SIGN_OFF]);
  });

  // A sign-off is of one result: a push that ends elsewhere is asked about again, whatever was said of the one before.
  for (const between of ["push", "turned-down", "send-back", "review commit"] as const) {
    test(`a changed result after sign-off waits for a new sign-off: ${between}`, () => {
      const home = oneRepoTeams();
      signOffOn(home);
      const alice = refundsPushed(home);
      const session = `t-unit-own-repo-signoff-result-${between.replace(" ", "-")}`;
      const lead = personsChat(session);
      says(home.dir, session, "/aidlc");
      const ask = next(home.dir, lead);
      expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", SIGN_OFF_UNMERGED]);
      const signed = signsOffLater(home.dir, session, "Sign it off");
      expect(signed.status, signed.out).toBe(0);
      if (between === "send-back") {
        mergeOnHost(home.remote, "refunds", "merge");
        expect(String(next(home.dir, lead).narration)).toContain("built by alice, done");
      }
      if (between === "turned-down" || between === "send-back") {
        const words = `${between} refunds, the totals are wrong`;
        says(home.dir, session, words);
        const repo = between === "turned-down" ? ["--repo", "."] : [];
        const r = run(UNIT, [between, "refunds", ...repo, "--person-words", words], home.dir, lead);
        expect(r.status, r.out).toBe(0);
      }
      const fix = 'export const built = "refunds, again";\n';
      if (between === "review commit") commitOnHost(home.remote, "refunds", { "src/refunds.ts": fix }, "review fix");
      next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
      if (between !== "review commit") {
        writeFileSync(join(alice, "src", "refunds.ts"), fix);
        expect(run(UNIT, ["push"], alice).status).toBe(0);
      }
      says(home.dir, session, "carry on");
      const again = next(home.dir, lead);
      // After their own no the lead knows why it comes again.
      const question = between === "push" || between === "review commit" ? changedSince(SIGN_OFF_UNMERGED) : SIGN_OFF_UNMERGED;
      expect([again.ask_type, again.question], shown(again)).toEqual(["unit-signoff", question]);
      notNow(home.dir, session, again, "typed");
      mergeOnHost(home.remote, "refunds", "merge");
      says(home.dir, session, "carry on");
      const board = next(home.dir, lead);
      expect(String(board.narration), shown(board)).toContain(WAITS_ROW);
      expect(String(board.narration)).toContain("reporting: waiting for refunds");
      if (between === "push") {
        const dep = cloneOf(home.remote, "bea");
        const take = takeIn("analytics", ["reporting", "--plan", fixtureIntentId8(home.dir), "--from", home.remote], dep);
        expect(take.status).not.toBe(0);
        expect(take.out).toContain("reporting waits on refunds");
      }
      const accepted = signsOffLater(home.dir, session, "The revised totals look good");
      expect(accepted.status, accepted.out).toBe(0);
      expect(String(next(home.dir, lead).narration)).toContain("reporting, open");
    });
  }

  test("a push that changes nothing keeps the sign-off", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home);
    const session = "t-unit-own-repo-signoff-same-heads";
    const lead = personsChat(session);
    expect(signsOffLater(home.dir, session, "sign off refunds").status).toBe(0);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "/aidlc");
    const step = next(home.dir, lead);
    expect(step.ask_type, shown(step)).not.toBe("unit-signoff");
    expect(run(UTILITY, ["status"], home.dir, lead).out).toContain("- refunds, payments space: built by alice, done");
  });

  // AI-DLC's notes alone, pushed after a turn-down: the result reads as it did when it was signed off, and the lead's
  // later no took that sign-off off the plan. Their words for it stay in the audit.
  test("a sign-off, a turn-down, then a push of AI-DLC's notes alone: the sign-off is asked again", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = cloneOf(home.remote, "alice");
    const record = builtHere(alice, "refunds", "refunds.ts");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const session = "t-unit-own-repo-signoff-down-notes";
    const lead = personsChat(session);
    expect(signsOffLater(home.dir, session, "sign off refunds").status).toBe(0);
    says(home.dir, session, "turn refunds down, the totals are wrong");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", ".", "--person-words", "the totals are wrong"], home.dir, lead).status).toBe(0);
    expect(wordOf(home, "refunds").signoff).toBeUndefined();
    expect(named(home.dir, "QUESTION_ANSWERED")?.[1]).toBe("sign off refunds");
    next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
    writeFileSync(join(record, "construction", "refunds", "code-generation", "code-summary.md"), "# Code summary\n\nThe totals, explained.\n");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    says(home.dir, session, "carry on");
    const again = next(home.dir, lead);
    expect([again.ask_type, again.question], shown(again)).toEqual(["unit-signoff", SIGN_OFF_UNMERGED]);
  });

  // Main merged into the Unit's branch moves its head and none of the Unit's own files.
  test("a sign-off, then main merged into the Unit's branch and pushed: the sign-off stands", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home);
    const session = "t-unit-own-repo-signoff-main-merged";
    expect(signsOffLater(home.dir, session, "sign off refunds").status).toBe(0);
    const signedAt = git(home.remote, ["rev-parse", "refunds"]);
    writeFileSync(join(home.dir, "README.md"), "# Fixture\n\nMoved on.\n");
    git(home.dir, ["add", "README.md"]);
    git(home.dir, ["commit", "-q", "-m", "main moves on", "--", "README.md"]);
    git(home.dir, ["push", "-q", "origin", "HEAD:main"]);
    git(alice, ["pull", "-q", "--no-rebase", "--no-edit", "origin", "main"]);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(git(home.remote, ["show", "refunds:README.md"])).toContain("Moved on.");
    expect(git(home.remote, ["rev-parse", "refunds"])).not.toBe(signedAt);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const step = next(home.dir, personsChat(session));
    expect(step.ask_type, shown(step)).toBeUndefined();
    expect(run(UTILITY, ["status"], home.dir, personsChat(session)).out).toContain("- refunds, payments space: built by alice, done");
  });

  // Each sign-off is of one result, also where the question waits for the merge.
  test("past the kept stages, other code pushed after each sign-off: the step that records the merge asks it, and other code after that sign-off asks again", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home, true);
    const session = "t-unit-own-repo-signoff-each";
    const lead = personsChat(session);
    const pushes = (text: string): void => {
      next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
      writeFileSync(join(alice, "src", "refunds.ts"), `export const built = "${text}";\n`);
      expect(run(UNIT, ["push"], alice).status).toBe(0);
    };
    expect(signsOffLater(home.dir, session, "sign off refunds").status).toBe(0);
    pushes("refunds, again");
    movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const ask = next(home.dir, lead);
    expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", changedSince(SIGN_OFF)]);
    // Pushed while the question stands: the answer is for what is there now, and says so.
    pushes("refunds, a third time");
    expect(String(signsOffLater(home.dir, session, "Sign it off").json?.notice)).toBe(`${SIGNED_OFF_UNMERGED}${COUNTS_NOW}`);
    pushes("refunds, a fourth time");
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const again = next(home.dir, lead);
    expect([again.ask_type, again.question], shown(again)).toEqual(["unit-signoff", changedSince(SIGN_OFF)]);
    picks(home.dir, session, again, "Not now");
    const later = `${session}-later`;
    says(home.dir, later, "go back to Functional Design");
    const back = next(home.dir, personsChat(later), ["--stage", "functional-design"]);
    const jump = /`[^`]*aidlc-jump\.ts (execute [^`]*)`/.exec(String(back.message ?? ""))?.[1];
    if (jump) expect(run(join(AIDLC_SRC, "tools", "aidlc-jump.ts"), jump.split(" "), home.dir, personsChat(later)).status).toBe(0);
    const offers = [back, next(home.dir, personsChat(later))].flatMap(offersOf);
    expect(offers).toContain(changedSince(SIGN_OFF_OFFER));
  });

  // Told from what this computer last read of the result, so only other code after the question is said.
  test("Sign it off after AI-DLC's notes alone were pushed while the question stood, and one with no question put: nothing is said of a change", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = cloneOf(home.remote, "alice");
    const record = builtHere(alice, "refunds", "refunds.ts");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const session = "t-unit-own-repo-signoff-asked-notes";
    says(home.dir, session, "/aidlc");
    expect(next(home.dir, personsChat(session)).ask_type).toBe("unit-signoff");
    writeFileSync(join(record, "construction", "refunds", "code-generation", "code-summary.md"), "# Code summary\n\nIn other words.\n");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(String(signsOffLater(home.dir, session, "Sign it off").json?.notice)).toBe(SIGNED_OFF_UNMERGED);
    writeFileSync(join(alice, "src", "refunds.ts"), 'export const built = "refunds, again";\n');
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(String(signsOffLater(home.dir, session, "I read the pull request, sign off refunds").json?.notice)).toBe(SIGNED_OFF_UNMERGED);
  });

  // A new take of the Unit is another build: the sign-off of the one before says nothing of it.
  test("a sign-off, the Unit opened again and built by someone else: the new result's question says nothing of a change since", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    const session = "t-unit-own-repo-signoff-new-take";
    const lead = personsChat(session);
    expect(signsOffLater(home.dir, session, "sign off refunds").status).toBe(0);
    says(home.dir, session, "open refunds again, bea builds it");
    const opened = run(UNIT, ["release", "refunds"], home.dir, lead);
    expect(opened.status, opened.out).toBe(0);
    const bea = cloneOf(home.remote, "bea");
    builtHere(bea, "refunds", "refunds-again.ts", "web");
    expect(run(UNIT, ["push", "--branch", "refunds-bea"], bea).status).toBe(0);
    says(home.dir, session, "carry on");
    const ask = next(home.dir, lead);
    expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", "refunds came back from bea: the repo not merged yet. Sign it off?"]);
  });

  // The answer is kept under the name every release looks for, so an update asks nothing again.
  test("Not now, then other code pushed: the answer stands in that chat, and a later chat offers the sign-off once", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    const alice = refundsPushed(home);
    const session = "t-unit-own-repo-signoff-notnow-push";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe(SIGN_OFF_UNMERGED);
    expect(existsSync(join(seededRecordDir(home.dir), ".aidlc-engine", "signoff-refunds.json"))).toBe(true);
    notNow(home.dir, session, ask, "typed");
    next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: `${session}-alice` });
    writeFileSync(join(alice, "src", "refunds.ts"), 'export const built = "refunds, again";\n');
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    says(home.dir, session, "carry on");
    const board = next(home.dir, personsChat(session));
    expect(board.kind, shown(board)).toBe("print");
    expect(String(board.narration)).toContain("- refunds, payments space: built by alice, the repo not merged yet, waiting for your sign-off");
    expect(offersOf(board)).not.toContain(SIGN_OFF_OFFER);
    const later = `${session}-later`;
    says(home.dir, later, "/aidlc");
    const first = next(home.dir, personsChat(later));
    expect([first.kind, offersOf(first).filter((offer) => offer === SIGN_OFF_OFFER)], shown(first)).toEqual(["print", [SIGN_OFF_OFFER]]);
  });

  // Two results waiting: each asked once, in turn.
  test("on a Unit stage, two merged Units waiting for the lead's sign-off are asked about in turn, each once", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    const bea = cloneOf(home.remote, "bea");
    builtHere(bea, "checkout-ui", "checkout.ts", "web");
    expect(run(UNIT, ["push"], bea).status).toBe(0);
    mergeOnHost(home.remote, "refunds", "merge");
    mergeOnHost(home.remote, "checkout-ui", "merge");
    const session = "t-unit-own-repo-signoff-two";
    const lead = personsChat(session);
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, lead);
    expect(first.question, shown(first)).toBe("checkout-ui came back from bea: the repo merged. Sign it off?");
    notNow(home.dir, session, first, "typed");
    const second = next(home.dir, lead);
    expect(second.question, shown(second)).toBe(SIGN_OFF);
    notNow(home.dir, session, second, "typed");
    const board = next(home.dir, lead);
    expect(board.kind, shown(board)).toBe("print");
    expect(String(board.narration)).toContain(WAITS_ROW);
    expect(String(board.narration)).toContain("- checkout-ui, web space: built by bea, the repo merged, waiting for your sign-off");
    expect(offersOf(board).filter((offer) => offer.endsWith("Sign it off?"))).toEqual([]);
  });

  // Asked while not merged and answered: on the board it is not put again, nor at the merge past the kept stages.
  test("asked on a Unit stage while not merged and answered Not now: neither the board nor the merge's step past the kept stages asks again", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    const session = "t-unit-own-repo-signoff-unmerged";
    const lead = personsChat(session);
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, lead);
    expect(ask.question, shown(ask)).toBe(SIGN_OFF_UNMERGED);
    picks(home.dir, session, ask, "Not now");
    const board = next(home.dir, lead);
    expect(board.kind, shown(board)).toBe("print");
    movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const step = next(home.dir, lead);
    expect([step.kind, step.stage], shown(step)).toEqual(["run-stage", "build-and-test"]);
    expect(noticesOf(step)).toContain("the repo merged refunds. Written on the plan.");
    expect(run(UTILITY, ["status"], home.dir, lead).out).toContain(WAITS_ROW);
  });

  // Back on the Unit stages in the chat that answered past them: the board, with neither the question nor its offer.
  test("past the kept stages, Not now, then back on Functional Design in the same chat: the board's row, no question and no sign-off offer", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    const session = "t-unit-own-repo-signoff-back";
    const lead = personsChat(session);
    movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    const ask = next(home.dir, lead);
    expect(ask.question, shown(ask)).toBe(SIGN_OFF);
    picks(home.dir, session, ask, "Not now");
    says(home.dir, session, "go back to Functional Design");
    const back = next(home.dir, lead, ["--stage", "functional-design"]);
    const jump = /`[^`]*aidlc-jump\.ts (execute [^`]*)`/.exec(String(back.message ?? ""))?.[1];
    if (jump) expect(run(join(AIDLC_SRC, "tools", "aidlc-jump.ts"), jump.split(" "), home.dir, lead).status).toBe(0);
    for (const step of [back, next(home.dir, lead), next(home.dir, lead)]) {
      expect(step.kind, shown(step)).toBe("print");
      expect(String(step.narration)).toContain(WAITS_ROW);
      expect(offersOf(step)).not.toContain(SIGN_OFF_OFFER);
    }
  });

  // Over an open gate the question waits for the stage boundary, as the project type's question does.
  test("past the kept stages with Build and Test's gate open: the gate's step says the merge, and the question comes after the approval", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    const session = "t-unit-own-repo-signoff-gate";
    const lead = personsChat(session);
    movesOnPast(home, session);
    expect(run(ORCH, ["report", "--stage", "build-and-test", "--result", "awaiting-approval"], home.dir, lead).status).toBe(0);
    mergeOnHost(home.remote, "refunds", "merge");
    const gate = next(home.dir, lead);
    expect([gate.kind, gate.stage], shown(gate)).toEqual(["run-stage", "build-and-test"]);
    expect(String(gate.narration)).toStartWith("Build and Test is ready for your review.");
    expect(noticesOf(gate)).toContain("the repo merged refunds. Written on the plan.");
    const elsewhere = next(home.dir, personsChat(`${session}-new`));
    expect([elsewhere.kind, elsewhere.stage], shown(elsewhere)).toEqual(["run-stage", "build-and-test"]);
    const id = says(home.dir, session, "Approve");
    expect(run(ORCH, ["report", "--stage", "build-and-test", "--result", "approved", "--user-input", "Approve", "--message", id], home.dir, lead).status).toBe(0);
    const ask = next(home.dir, lead);
    expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-signoff", SIGN_OFF]);
    picks(home.dir, session, ask, "Not now");
    const on = next(home.dir, lead);
    expect([on.kind, on.stage], shown(on)).toEqual(["run-stage", "ci-pipeline"]);
  });

  // An unattended run has nobody to answer: on a Unit stage the board, past the kept stages the stage, no question.
  test("an unattended run with the lead's sign-off on asks nothing: the board and its offer on a Unit stage, Build and Test past the kept stages", () => {
    const board = oneRepoTeams();
    signOffOn(board);
    refundsPushed(board);
    mergeOnHost(board.remote, "refunds", "merge");
    const unattended = (session: string): NodeJS.ProcessEnv => ({ ...ENV, AIDLC_SESSION_OVERRIDE: session, AIDLC_UNATTENDED: "1" });
    const first = next(board.dir, unattended("t-unit-own-repo-signoff-unattended-board"));
    expect([first.kind, offersOf(first).filter((offer) => offer === SIGN_OFF_OFFER)], shown(first)).toEqual(["print", [SIGN_OFF_OFFER]]);
    expect(String(first.narration)).toContain(WAITS_ROW);
    const past = oneRepoTeams();
    signOffOn(past);
    refundsPushed(past, true);
    const lead = unattended("t-unit-own-repo-signoff-unattended-past");
    next(past.dir, lead, ["--stage", "build-and-test"]);
    mergeOnHost(past.remote, "refunds", "merge");
    for (let i = 0; i < 2; i++) {
      const step = next(past.dir, lead);
      expect([step.kind, step.stage], shown(step)).toEqual(["run-stage", "build-and-test"]);
    }
  });

  // The move's notice says a merged Unit that waits for the lead's sign-off as waiting, not landing.
  test("moving main on past the Unit stages after Not now on the board: the move's notice says the merged Unit waits for your sign-off", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-repo-signoff-move";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe(SIGN_OFF);
    picks(home.dir, session, ask, "Not now");
    const moved = movesOnPast(home, session);
    expect(noticesOf(moved), shown(moved)).toContain("Moved to Build and Test. You can go back to Functional Design any time. " +
      "Still open on main, and landing as they finish: checkout-ui (web); reporting, not taken yet. refunds waits for your sign-off.");
  });

  // The lead's word on a Unit with no --message: their latest message in this chat since the last decision, a reply or
  // one held while an engine question was on screen, whichever question it was.
  const typed = (dir: string, session: string, words: string): string => {
    says(dir, session, words);
    const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === session);
    return auditBlockField(turn!.block, "Message Id") ?? "";
  };
  // The agent's command for a Unit verb, the lead's words in the request file it names.
  const leadRuns = (dir: string, session: string, args: string[], words: string): ReturnType<typeof run> => {
    const file = `unit-${args[0]}-${args[1]}.txt`;
    mkdirSync(join(dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
    writeFileSync(join(dir, "aidlc", ".aidlc-engine", "request-text", file), `${words}\n`);
    return run(UNIT, [...args, "--request-file", `aidlc/.aidlc-engine/request-text/${file}`], dir, personsChat(session));
  };
  const runs = (dir: string, session: string, args: string[], words: string): void => {
    const r = leadRuns(dir, session, args, words);
    expect(r.status, r.out).toBe(0);
  };
  // The message the latest row of `event` names, and the words it keeps as theirs.
  const named = (dir: string, event: string): Array<string | null> => {
    const row = readAuditShardEvents(dir).findLast((entry) => entry.event === event);
    return [auditBlockField(row!.block, "Message Id"), auditBlockField(row!.block, "Person Reply")];
  };
  const wordOf = (home: ReturnType<typeof makeHome>, unit: string): Record<string, unknown> =>
    (JSON.parse(git(home.remote, ["show", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}:plan.json`])) as
      { units: Array<{ name: string; word?: Record<string, unknown> }> }).units.find((entry) => entry.name === unit)?.word ?? {};
  // A teammate's change to the requirements of their Unit, proposed to the lead.
  const proposes = (home: ReturnType<typeof makeHome>, who: string, unit: string, file: string, space: string, words: string): void => {
    const clone = cloneOf(home.remote, who);
    const record = builtHere(clone, unit, file, space);
    writeFileSync(join(record, "inception", "requirements-analysis", "requirements.md"), `# Requirements\n\nFR1 ${words}.\n`);
    const r = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", words], clone);
    expect(r.status, r.out).toBe(0);
  };

  test("Not now to the sign-off, then a proposal's question on screen, then a typed sign-off: its row names that message and its words, never the Not now", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-repo-word-over-amend";
    says(home.dir, session, "/aidlc");
    notNow(home.dir, session, next(home.dir, personsChat(session)), "typed");
    proposes(home, "bea", "checkout-ui", "checkout.ts", "web", "a guest checkout");
    expect(next(home.dir, personsChat(session)).ask_type).toBe("unit-amend");
    const later = typed(home.dir, session, "sign off refunds now");
    runs(home.dir, session, ["sign-off", "refunds"], "sign off refunds now");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([later, "sign off refunds now"]);
  });

  test("Not now to refunds' sign-off, checkout-ui's picked and run, then a typed sign-off of refunds: each row names its own message", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-repo-word-two-units";
    says(home.dir, session, "/aidlc");
    notNow(home.dir, session, next(home.dir, personsChat(session)), "typed");
    const bea = cloneOf(home.remote, "bea");
    builtHere(bea, "checkout-ui", "checkout.ts", "web");
    expect(run(UNIT, ["push"], bea).status).toBe(0);
    mergeOnHost(home.remote, "checkout-ui", "merge");
    const second = next(home.dir, personsChat(session));
    expect(second.question).toBe("checkout-ui came back from bea: the repo merged. Sign it off?");
    picks(home.dir, session, second, "Sign it off");
    const pick = auditBlockField(readAuditShardEvents(home.dir).findLast((row) => row.event === "HUMAN_TURN")!.block, "Message Id");
    runs(home.dir, session, ["sign-off", "checkout-ui"], "Sign it off");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([pick, "Sign it off"]);
    next(home.dir, personsChat(session));
    const later = typed(home.dir, session, "sign off refunds");
    runs(home.dir, session, ["sign-off", "refunds"], "sign off refunds");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([later, "sign off refunds"]);
  });

  test("with the sign-off question on screen, a typed send-back: its row names that message and its words, never the reply before it", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    const session = "t-unit-own-repo-word-held-send-back";
    movesOnPast(home, session);
    mergeOnHost(home.remote, "refunds", "merge");
    says(home.dir, session, "carry on");
    expect(next(home.dir, personsChat(session)).question).toBe(SIGN_OFF);
    const back = typed(home.dir, session, "send refunds back, the total is off by one");
    runs(home.dir, session, ["send-back", "refunds"], "send refunds back, the total is off by one");
    expect(named(home.dir, "UNIT_SENT_BACK")).toEqual([back, "send refunds back, the total is off by one"]);
  });

  test("with the sign-off question on screen, a typed turn-down: the plan keeps the lead's words as theirs", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home, true);
    const session = "t-unit-own-repo-word-held-turn-down";
    says(home.dir, session, "/aidlc");
    expect(next(home.dir, personsChat(session)).question).toBe(SIGN_OFF_UNMERGED);
    says(home.dir, session, "turn refunds down, the totals are wrong");
    runs(home.dir, session, ["turned-down", "refunds", "--repo", "."], "turn refunds down, the totals are wrong");
    expect(wordOf(home, "refunds").turned_down).toMatchObject({ person_reply: "turn refunds down, the totals are wrong" });
  });

  // An autonomy grant named the held message, so it no longer stands; the command to AIDLC after it is no word of
  // theirs. The record keeps whole seconds, so the grant comes a second after the message, as in a run.
  test("the latest message held, an autonomy grant named on it, then a command to AIDLC: the sign-off's row names no message, never an older one", () => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-repo-word-held-spent";
    says(home.dir, session, "carry on");
    expect(next(home.dir, personsChat(session)).question).toBe(SIGN_OFF);
    const words = "sign off refunds, and run Construction on its own from here";
    const held = typed(home.dir, session, words);
    Bun.sleepSync(1100);
    const granted = run(join(AIDLC_SRC, "tools", "aidlc-bolt.ts"), ["set-autonomy", "--mode", "autonomous", "--message", held], home.dir, personsChat(session));
    expect(granted.status, granted.out).toBe(0);
    says(home.dir, session, "/aidlc");
    next(home.dir, personsChat(session));
    runs(home.dir, session, ["sign-off", "refunds"], words);
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([null, null]);
  });

  for (const where of ["the same chat", "a new chat"] as const) {
    test(`one sign-off question, Not now, then the sign-off later in ${where}: its row names the later message`, () => {
      const home = oneRepoTeams();
      signOffOn(home);
      refundsPushed(home);
      mergeOnHost(home.remote, "refunds", "merge");
      const session = `t-unit-own-repo-word-one-${where === "the same chat" ? "same" : "new"}`;
      says(home.dir, session, "/aidlc");
      notNow(home.dir, session, next(home.dir, personsChat(session)), "typed");
      const chat = where === "the same chat" ? session : `${session}-2`;
      const later = typed(home.dir, chat, "sign off refunds now");
      runs(home.dir, chat, ["sign-off", "refunds"], "sign off refunds now");
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([later, "sign off refunds now"]);
    });
  }

  for (const answer of ["Sign it off picked", "Sign it off typed", "Approve it picked", "Turn it down picked"] as const) {
    test(`an answer while its question is on screen, ${answer}: its row names that message and its words`, () => {
      const home = oneRepoTeams();
      const session = `t-unit-own-repo-word-on-screen-${answer.replace(/ /g, "-").toLowerCase()}`;
      const signs = answer.startsWith("Sign");
      if (signs) {
        signOffOn(home);
        refundsPushed(home);
        mergeOnHost(home.remote, "refunds", "merge");
      } else {
        proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
      }
      says(home.dir, session, "/aidlc");
      const ask = next(home.dir, personsChat(session));
      expect(ask.ask_type).toBe(signs ? "unit-signoff" : "unit-amend");
      const label = signs ? "Sign it off" : answer.startsWith("Approve") ? "Approve it" : "Turn it down";
      const words = answer === "Sign it off typed" ? "yes, sign it off" : label;
      if (answer.endsWith("typed")) says(home.dir, session, words);
      else picks(home.dir, session, ask, label);
      const id = auditBlockField(readAuditShardEvents(home.dir).findLast((row) => row.event === "HUMAN_TURN")!.block, "Message Id");
      if (signs) runs(home.dir, session, ["sign-off", "refunds"], words);
      else runs(home.dir, session, ["amend", "refunds", "--input", "requirements.md", "--answer", label === "Approve it" ? "approve" : "reject"], words);
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([id, words]);
    });
  }

  test("with no question on screen, each verb's row or the plan's word is the latest message's own words", () => {
    const plain = (session: string, words: string): { home: ReturnType<typeof makeHome>; id: string } => {
      const home = oneRepoTeams();
      refundsPushed(home, true);
      says(home.dir, session, "/aidlc");
      expect(next(home.dir, personsChat(session)).kind).toBe("print");
      return { home, id: typed(home.dir, session, words) };
    };
    {
      const { home } = plain("t-unit-own-repo-word-plain-turn-down", "turn refunds down, the totals are wrong");
      runs(home.dir, "t-unit-own-repo-word-plain-turn-down", ["turned-down", "refunds", "--repo", "."], "turn refunds down, the totals are wrong");
      expect(wordOf(home, "refunds").turned_down).toMatchObject({ person_reply: "turn refunds down, the totals are wrong" });
    }
    {
      const { home } = plain("t-unit-own-repo-word-plain-merged", "refunds is merged in the repo");
      runs(home.dir, "t-unit-own-repo-word-plain-merged", ["merged", "refunds", "--repo", "."], "refunds is merged in the repo");
      expect(wordOf(home, "refunds")).toMatchObject({ said_merged: [{ repo: ".", words: "refunds is merged in the repo" }] });
    }
    {
      const { home, id } = plain("t-unit-own-repo-word-plain-sign-off", "sign off refunds");
      runs(home.dir, "t-unit-own-repo-word-plain-sign-off", ["sign-off", "refunds"], "sign off refunds");
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([id, "sign off refunds"]);
    }
    {
      const home = oneRepoTeams();
      refundsPushed(home, true);
      const session = "t-unit-own-repo-word-plain-send-back";
      movesOnPast(home, session);
      mergeOnHost(home.remote, "refunds", "merge");
      says(home.dir, session, "carry on");
      expect(next(home.dir, personsChat(session)).kind).toBe("run-stage");
      const back = typed(home.dir, session, "send refunds back, the total is off by one");
      runs(home.dir, session, ["send-back", "refunds"], "send refunds back, the total is off by one");
      expect(named(home.dir, "UNIT_SENT_BACK")).toEqual([back, "send refunds back, the total is off by one"]);
    }
    {
      const home = oneRepoTeams();
      proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
      const session = "t-unit-own-repo-word-plain-amend";
      const answer = typed(home.dir, session, "approve alice's change");
      runs(home.dir, session, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve"], "approve alice's change");
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([answer, "approve alice's change"]);
    }
  });

  test("the lead's word for a sign-off: the message --message names, a refusal with no word of theirs, a message kept only in part, and hooks off", () => {
    const merged = (): ReturnType<typeof makeHome> => {
      const home = oneRepoTeams();
      signOffOn(home);
      refundsPushed(home);
      mergeOnHost(home.remote, "refunds", "merge");
      return home;
    };
    {
      const home = merged();
      const session = "t-unit-own-repo-word-named";
      const first = typed(home.dir, session, "I will sign refunds off");
      says(home.dir, session, "and something else entirely");
      const r = run(UNIT, ["sign-off", "refunds", "--message", first], home.dir, personsChat(session));
      expect(r.status, r.out).toBe(0);
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([first, "I will sign refunds off"]);
    }
    {
      const home = merged();
      const r = run(UNIT, ["sign-off", "refunds"], home.dir, personsChat("t-unit-own-repo-word-none"));
      expect(r.status).toBe(1);
      expect(r.json?.error).toBe("The sign-off is the person's own word: ask them first, then run this with their words. If the person " +
        "already replied, that reply was not recorded for this question. Tell them exactly this, with nothing about why: \"Your answer " +
        "didn't reach AI-DLC. Please give it once more. If it happens again, type /aidlc --doctor.\" Never offer to turn a check off for them.");
    }
    {
      const home = merged();
      const session = "t-unit-own-repo-word-cut";
      const cut = typed(home.dir, session, `sign off refunds ${"and more words ".repeat(700)}`);
      runs(home.dir, session, ["sign-off", "refunds"], "sign off refunds");
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([cut, null]);
    }
    {
      const home = merged();
      appendAuditEntry("HUMAN_TURN", { "Person Reply": "sign off refunds" }, home.dir);
      mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
      writeFileSync(join(home.dir, "aidlc", ".aidlc-engine", "request-text", "unit-sign-off-refunds.txt"), "sign off refunds\n");
      const r = run(UNIT, ["sign-off", "refunds", "--request-file", "aidlc/.aidlc-engine/request-text/unit-sign-off-refunds.txt"], home.dir, ENV);
      expect(r.status, r.out).toBe(0);
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([null, null]);
    }
  });

  // A team's proposed change to a shared input, asked of the lead on the board once; its answer counts, and the
  // board's offer of it says the question's own sentence once in a later chat.
  const proposedAt = (home: ReturnType<typeof makeHome>, unit: string): string =>
    relative(home.dir, join(seededRecordDir(home.dir), ".aidlc-engine", "proposed", unit, "inception", "requirements-analysis", "requirements.md"))
      .replaceAll("\\", "/");
  const proposal = (who: string, unit: string, words: string | null, at: string | null): string =>
    `${who} proposes a change to the requirements for ${unit}${words === null ? "" : ` ("${words}")`}.` +
    `${at === null ? "" : ` Their version is at ${at}.`} Approve it for every Unit that uses it, or turn it down?`;
  const waitsFor = (who: string): string => `the change ${who} proposed to the requirements waits for your answer`;
  const unattended = (session: string): NodeJS.ProcessEnv => ({ ...personsChat(session), AIDLC_UNATTENDED: "1" });
  const amendsLater = (dir: string, session: string, unit: string, answer: "approve" | "reject", words: string): string => {
    const id = typed(dir, session, words);
    runs(dir, session, ["amend", unit, "--input", "requirements.md", "--answer", answer], words);
    return id;
  };
  // refunds' sign-off waiting (alice's result merged) and bea's proposal for checkout-ui, with the lead's sign-off on.
  const bothWaiting = (): ReturnType<typeof makeHome> => {
    const home = oneRepoTeams();
    signOffOn(home);
    refundsPushed(home);
    mergeOnHost(home.remote, "refunds", "merge");
    proposes(home, "bea", "checkout-ui", "checkout.ts", "web", "a guest checkout");
    return home;
  };

  for (const how of ["typed", "picked"] as const) {
    test(`on the board, Not now ${how} to a team's proposed change: the same chat's board says it waits with no offer of it, a later chat offers it once, and the answer in their words ends it`, () => {
      const home = oneRepoTeams();
      proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
      const session = `t-unit-own-repo-amend-not-now-${how}`;
      says(home.dir, session, "/aidlc");
      const ask = next(home.dir, personsChat(session));
      expect([ask.ask_type, ask.question], shown(ask)).toEqual(["unit-amend", proposal("alice", "refunds", "faster refunds", proposedAt(home, "refunds"))]);
      notNow(home.dir, session, ask, how);
      for (let step = 1; step <= 2; step++) {
        const board = next(home.dir, personsChat(session));
        expect([board.kind, String(board.narration).includes(waitsFor("alice"))], shown(board)).toEqual(["print", true]);
        expect(offersOf(board).filter((offer) => offer.includes("proposes a change"))).toEqual([]);
      }
      const later = `${session}-later`;
      says(home.dir, later, "/aidlc");
      const offered = next(home.dir, personsChat(later), [], ORCH, { lookAgain: false });
      expect([offered.kind, offersOf(offered).filter((offer) => offer.includes("proposes a change"))], shown(offered))
        .toEqual(["print", [proposal("alice", "refunds", "faster refunds", proposedAt(home, "refunds"))]]);
      expect(offersOf(next(home.dir, personsChat(later))).filter((offer) => offer.includes("proposes a change"))).toEqual([]);
      const words = "approve alice's change to the requirements";
      const id = typed(home.dir, later, words);
      const answered = leadRuns(home.dir, later, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve"], words);
      expect(String(answered.json?.notice), answered.out).toBe("The requirements are changed here and on the plan, for refunds.");
      expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([id, words]);
      expect(String(next(home.dir, personsChat(later)).narration)).not.toContain("waits for your answer");
    });
  }

  test("two teams' proposed changes on the board: each asked once, in turn, then the board says both wait", () => {
    const home = oneRepoTeams();
    proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
    proposes(home, "bea", "checkout-ui", "checkout.ts", "web", "a guest checkout");
    const session = "t-unit-own-repo-amend-two";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, personsChat(session));
    expect([first.ask_type, first.question], shown(first)).toEqual(["unit-amend", proposal("bea", "checkout-ui", "a guest checkout", proposedAt(home, "checkout-ui"))]);
    notNow(home.dir, session, first, "typed");
    const second = next(home.dir, personsChat(session));
    expect([second.ask_type, second.question], shown(second)).toEqual(["unit-amend", proposal("alice", "refunds", "faster refunds", proposedAt(home, "refunds"))]);
    notNow(home.dir, session, second, "picked");
    const board = next(home.dir, personsChat(session));
    expect([board.kind, String(board.narration).includes(waitsFor("alice")), String(board.narration).includes(waitsFor("bea"))], shown(board))
      .toEqual(["print", true, true]);
  });

  test("with the lead's sign-off on, a merged result and a proposed change waiting in one chat: each asked once, Not now to each, then the board with both rows", () => {
    const home = bothWaiting();
    const session = "t-unit-own-repo-amend-and-sign-off";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, personsChat(session));
    expect([first.ask_type, first.question], shown(first)).toEqual(["unit-amend", proposal("bea", "checkout-ui", "a guest checkout", proposedAt(home, "checkout-ui"))]);
    expect(noticesOf(first)).toContain("the repo merged refunds. Written on the plan.");
    notNow(home.dir, session, first, "typed");
    const second = next(home.dir, personsChat(session));
    expect([second.ask_type, second.question], shown(second)).toEqual(["unit-signoff", SIGN_OFF]);
    notNow(home.dir, session, second, "picked");
    const board = next(home.dir, personsChat(session));
    expect([board.kind, String(board.narration).includes(WAITS_ROW), String(board.narration).includes(waitsFor("bea"))], shown(board))
      .toEqual(["print", true, true]);
    expect(offersOf(board).filter((offer) => offer.includes("proposes a change") || offer === SIGN_OFF_OFFER)).toEqual([]);
    const after = next(home.dir, personsChat(session));
    expect([after.kind, offersOf(after)], shown(after)).toEqual(["print", []]);
  });

  test("two Not nows in one chat, then the change approved and the sign-off in the lead's words: each row names its own message", () => {
    const home = bothWaiting();
    const session = "t-unit-own-repo-amend-later-both";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, personsChat(session));
    expect(first.ask_type).toBe("unit-amend");
    notNow(home.dir, session, first, "typed");
    const second = next(home.dir, personsChat(session));
    expect(second.ask_type, shown(second)).toBe("unit-signoff");
    notNow(home.dir, session, second, "picked");
    expect(next(home.dir, personsChat(session)).kind).toBe("print");
    const amend = amendsLater(home.dir, session, "checkout-ui", "approve", "approve the change of bea to the requirements");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([amend, "approve the change of bea to the requirements"]);
    const sign = typed(home.dir, session, "sign off refunds now");
    runs(home.dir, session, ["sign-off", "refunds"], "sign off refunds now");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([sign, "sign off refunds now"]);
  });

  test("Not now to a proposed change, Sign it off picked, then the change turned down in the lead's words: each row names its own message", () => {
    const home = bothWaiting();
    const session = "t-unit-own-repo-amend-later-turn-down";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, personsChat(session));
    expect(first.ask_type).toBe("unit-amend");
    notNow(home.dir, session, first, "typed");
    const second = next(home.dir, personsChat(session));
    expect(second.ask_type, shown(second)).toBe("unit-signoff");
    picks(home.dir, session, second, "Sign it off");
    const pick = auditBlockField(readAuditShardEvents(home.dir).findLast((row) => row.event === "HUMAN_TURN")!.block, "Message Id");
    runs(home.dir, session, ["sign-off", "refunds"], "Sign it off");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([pick, "Sign it off"]);
    next(home.dir, personsChat(session));
    const down = amendsLater(home.dir, session, "checkout-ui", "reject", "turn down the change of bea");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([down, "turn down the change of bea"]);
  });

  // An unattended run has nobody to answer: the board's row says the change waits, and nothing holds Build and Test.
  test("an unattended run with a team's proposed change waiting asks nothing: the board with its row on a Unit stage, Build and Test once every team Unit has merged", () => {
    const home = oneRepoTeams();
    const alice = cloneOf(home.remote, "alice");
    const record = builtHere(alice, "refunds", "refunds.ts");
    writeFileSync(join(record, "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 faster refunds.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "faster refunds"], alice).status).toBe(0);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    for (let step = 1; step <= 2; step++) {
      const board = next(home.dir, unattended("t-unit-own-repo-amend-unattended"));
      expect([board.kind, String(board.narration).includes(`built by alice, the repo not merged yet; ${waitsFor("alice")}`)], shown(board))
        .toEqual(["print", true]);
    }
    const bea = cloneOf(home.remote, "bea");
    builtHere(bea, "checkout-ui", "checkout.ts", "web");
    expect(run(UNIT, ["push"], bea).status).toBe(0);
    for (const unit of ["refunds", "checkout-ui"]) mergeOnHost(home.remote, unit, "merge");
    const carol = cloneOf(home.remote, "carol");
    builtHere(carol, "reporting", "reporting.ts", "data");
    expect(run(UNIT, ["push"], carol).status).toBe(0);
    mergeOnHost(home.remote, "reporting", "merge");
    const steps = [1, 2, 3].map(() => next(home.dir, unattended("t-unit-own-repo-amend-unattended-end")));
    expect(steps.map((step) => step.ask_type ?? null), steps.map(shown).join("\n")).not.toContain("unit-amend");
    expect(steps.some((step) => step.kind === "run-stage" && String(step.narration).startsWith("Now working on Build and Test"))).toBe(true);
    expect(existsSync(join(home.dir, ...proposedAt(home, "refunds").split("/")))).toBe(false);
  });

  test("an unattended run with a team's proposed change waiting: the Approve it command, run with no message of the lead's, is refused and records nothing", () => {
    const home = oneRepoTeams();
    proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
    const session = "t-unit-own-repo-amend-unattended-approve";
    next(home.dir, unattended(session));
    mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
    writeFileSync(join(home.dir, "aidlc", ".aidlc-engine", "request-text", "unit-amend-refunds.txt"), "Approve it\n");
    const r = run(UNIT, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve", "--request-file", "aidlc/.aidlc-engine/request-text/unit-amend-refunds.txt"], home.dir, unattended(session));
    expect(r.status).toBe(1);
    expect(r.json?.error).toBe("The answer to a proposed change is the person's own word: ask them first, then run this with their words. " +
      "AIDLC_UNATTENDED=1 is set, so automated prompt submissions cannot count as a human reply. Unset AIDLC_UNATTENDED before " +
      "returning to interactive mode, then submit a new human response.");
    expect(readAuditShardEvents(home.dir).some((row) => row.event === "QUESTION_ANSWERED")).toBe(false);
    // Nothing was answered: the lead's next step in a chat of theirs asks it.
    says(home.dir, `${session}-lead`, "/aidlc");
    expect(next(home.dir, personsChat(`${session}-lead`)).ask_type).toBe("unit-amend");
  });

  for (const words of ["faster refunds", null] as const) {
    test(`the board's offer of a team's proposed change says the question's own sentence, ${words === null ? "with no words of theirs" : "with their words"}, naming their version only where it is written here, and writes nothing`, () => {
      const home = oneRepoTeams();
      const alice = cloneOf(home.remote, "alice");
      const record = builtHere(alice, "refunds", "refunds.ts");
      writeFileSync(join(record, "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 faster refunds.\n");
      expect(run(UNIT, ["propose", "--input", "requirements.md", ...(words === null ? [] : ["--person-words", words])], alice).status).toBe(0);
      const at = proposedAt(home, "refunds");
      const session = `t-unit-own-repo-amend-offer-${words === null ? "no-words" : "words"}`;
      // A look that puts no question: its offer has no path, and their version is not written.
      const look = next(home.dir, unattended(`${session}-look`));
      expect(offersOf(look), shown(look)).toContain(proposal("alice", "refunds", words, null));
      expect(existsSync(join(home.dir, ...at.split("/")))).toBe(false);
      says(home.dir, session, "/aidlc");
      const ask = next(home.dir, personsChat(session));
      expect(ask.question).toBe(proposal("alice", "refunds", words, at));
      expect(existsSync(join(home.dir, ...at.split("/")))).toBe(true);
      says(home.dir, session, "Not now");
      expect(offersOf(next(home.dir, personsChat(session))).filter((offer) => offer.includes("proposes a change"))).toEqual([]);
      const later = `${session}-later`;
      says(home.dir, later, "/aidlc");
      expect(offersOf(next(home.dir, personsChat(later), [], ORCH, { lookAgain: false })).filter((offer) => offer.includes("proposes a change")))
        .toEqual([proposal("alice", "refunds", words, at)]);
    });
  }

  test("Not now to a proposed change, then the answer in the lead's words in the same chat: its row names that message and their words", () => {
    const home = oneRepoTeams();
    proposes(home, "alice", "refunds", "refunds.ts", "payments", "faster refunds");
    const session = "t-unit-own-repo-amend-same-chat";
    says(home.dir, session, "/aidlc");
    expect(next(home.dir, personsChat(session)).ask_type).toBe("unit-amend");
    says(home.dir, session, "Not now");
    next(home.dir, personsChat(session));
    const id = amendsLater(home.dir, session, "refunds", "approve", "approve alice's change to the requirements");
    expect(named(home.dir, "QUESTION_ANSWERED")).toEqual([id, "approve alice's change to the requirements"]);
  });

  // Off means a team's result no longer waits for the lead: it goes only on their message or their own command,
  // never on an unattended run's, while turning it on needs nobody's word. Each command a case runs itself (the
  // fixture's own setup aside) runs with a home folder the case made.
  describe("the lead's sign-off goes off only when the lead asks", () => {
    const leadSignOff = (dir: string): string | undefined => /^- \*\*Lead Sign-off\*\*: ?(.*)$/m.exec(stateOf(dir))?.[1]?.trim();
    const ownHome = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const scratch = tempDir("lead-home");
      return { ...env, HOME: scratch, USERPROFILE: scratch };
    };
    const asks = (dir: string, env: NodeJS.ProcessEnv, session: string, prompt: string): string => {
      const said = hook(dir, env, { hook_event_name: "UserPromptSubmit", session_id: session, prompt });
      expect(said.status, said.out).toBe(0);
      const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === session);
      return auditBlockField(turn!.block, "Message Id") ?? "";
    };
    const signedOffOn = (): ReturnType<typeof makeHome> => {
      const home = oneRepoTeams();
      signOffOn(home);
      expect(leadSignOff(home.dir)).toBe("on");
      return home;
    };

    test("with no message of the lead's named, turning it off is refused and it stays on", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-unasked";
      const chat = ownHome(personsChat(session));
      asks(home.dir, chat, session, "how are the teams doing?");
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, chat);
      expect(off.status, off.out).not.toBe(0);
      expect(String(off.json?.error)).toContain("No message of the person's that asks to change the sign-off setting is named.");
      expect(leadSignOff(home.dir)).toBe("on");
    });

    // The message the retry names may be the reply that asked for it, so nothing after the retry says they have not answered.
    test("with a message of the lead's on record and none named, the refusal names that message to run it again with, and says nothing after it", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-retry";
      const chat = ownHome(personsChat(session));
      const id = asks(home.dir, chat, session, "stop asking me to sign off each result");
      const at = listMessages(home.dir).find((message) => message.id === id)?.at;
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, chat);
      expect(off.status, off.out).not.toBe(0);
      expect(String(off.json?.error)).toBe(`If their message ${id} (sent ${at}) asked for it, run the same command with ` +
        "--message <id>. Otherwise: No message of the person's that asks to change the sign-off setting is named. " +
        "Change it only when they ask for it, never to clear a refusal or on your own.");
      expect(leadSignOff(home.dir)).toBe("on");
    });

    test("with no message of the lead's that can stand and none named, the refusal still ends with the step to wait for their reply", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-said-elsewhere";
      asks(home.dir, ownHome(personsChat(session)), session, "how are the teams doing?");
      // From a second chat where nothing was typed, no message of theirs can stand.
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, ownHome(personsChat(`${session}-second`)));
      expect(off.status, off.out).not.toBe(0);
      expect(String(off.json?.error)).toBe("No message of the person's that asks to change the sign-off setting is named. " +
        "Change it only when they ask for it, never to clear a refusal or on your own. The person has not answered yet: " +
        "end your turn; their next reply answers it.");
      expect(leadSignOff(home.dir)).toBe("on");
    });

    test("on the lead's own message it goes off, and the record keeps their words and that message", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-asked";
      const chat = ownHome(personsChat(session));
      const id = asks(home.dir, chat, session, "stop asking me to sign off each result");
      const off = run(UNIT, ["lead-sign-off", "off", "--message", id], home.dir, chat);
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
      const row = readAuditShardEvents(home.dir).findLast((entry) => entry.event === "LEAD_SIGN_OFF_SET")!;
      expect(["Mode", "Message Id", "Person Words"].map((name) => auditBlockField(row.block, name)))
        .toEqual(["off", id, "stop asking me to sign off each result"]);
    });

    test("an unattended run never turns it off, whatever presence bypass is in force", () => {
      const home = signedOffOn();
      const unattended = ownHome({ ...ENV, AIDLC_SESSION_OVERRIDE: "t-unit-own-repo-sign-off-off-unattended", AIDLC_UNATTENDED: "1" });
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, unattended);
      expect(off.status, off.out).not.toBe(0);
      // The line ends with the presence step an unattended run gets wherever the person's word is needed.
      expect(String(off.json?.error)).toStartWith("An unattended run does not change the sign-off setting: it changes when the " +
        "person asks for it. AIDLC_UNATTENDED=1 is set, so automated prompt submissions cannot count as a human reply.");
      expect(leadSignOff(home.dir)).toBe("on");
    });

    test("typed as the lead's own command, it goes off with no message named", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-typed";
      const chat = ownHome(personsChat(session));
      asks(home.dir, chat, session, "/aidlc unit lead-sign-off off");
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, chat);
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
    });

    // The typed line carries no words of theirs, so no message proof stands behind it: named with --message it is
    // still their own command.
    test("typed as the lead's own command and that line named with --message, it goes off", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-typed-named";
      const chat = ownHome(personsChat(session));
      const typed = asks(home.dir, chat, session, "/aidlc unit lead-sign-off off");
      expect(typed).toMatch(/^[0-9a-f]{8}$/);
      const off = run(UNIT, ["lead-sign-off", "off", "--message", typed], home.dir, chat);
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
    });

    test("run at the lead's own terminal, it goes off with no message named", () => {
      const home = signedOffOn();
      const terminal = ownHome({ ...ENV, AIDLC_TEST_CONFIG_TTY: "1", TERM_PROGRAM: "" });
      for (const key of Object.keys(terminal)) {
        if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) delete terminal[key];
      }
      for (const key of ["AIDLC_SKIP_HUMAN_PRESENCE_GUARD", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE"]) delete terminal[key];
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, terminal);
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
    });

    test("turning it on needs nobody's word: in a chat where nothing was said, and in an unattended run", () => {
      const home = oneRepoTeams();
      const on = run(UNIT, ["lead-sign-off", "on"], home.dir, ownHome(personsChat("t-unit-own-repo-sign-off-on-unasked")));
      expect(on.status, on.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("on");
      expect(run(UNIT, ["lead-sign-off", "off"], home.dir, ownHome(ENV)).status).toBe(0);
      const unattended = ownHome({ ...ENV, AIDLC_SESSION_OVERRIDE: "t-unit-own-repo-sign-off-on-unattended", AIDLC_UNATTENDED: "1" });
      const again = run(UNIT, ["lead-sign-off", "on"], home.dir, unattended);
      expect(again.status, again.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("on");
    });

    test("typed as the lead's own command where the command names no chat, it goes off with no message named", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-typed-no-chat";
      asks(home.dir, ownHome(personsChat(session)), session, "/aidlc unit lead-sign-off off");
      const unnamed = ownHome(personsChat(session));
      for (const key of ["AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE"]) delete unnamed[key];
      const off = run(UNIT, ["lead-sign-off", "off"], home.dir, unnamed);
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
    });

    // Their words go on the row only from the message the agent names: an
    // earlier reply of theirs never stands in for words they did not give.
    test("an earlier reply of the lead's never goes on the row: on with no message named, off when already off, and a typed off", () => {
      const home = oneRepoTeams();
      const session = "t-unit-own-repo-sign-off-no-borrowed-words";
      const chat = ownHome(personsChat(session));
      asks(home.dir, chat, session, "Not now");
      expect(run(UNIT, ["lead-sign-off", "on"], home.dir, chat).status).toBe(0);
      expect(run(UNIT, ["lead-sign-off", "off"], home.dir, ownHome(ENV)).status).toBe(0);
      expect(run(UNIT, ["lead-sign-off", "off"], home.dir, chat).status).toBe(0);
      expect(run(UNIT, ["lead-sign-off", "on"], home.dir, ownHome(ENV)).status).toBe(0);
      asks(home.dir, chat, session, "/aidlc unit lead-sign-off off");
      const typed = run(UNIT, ["lead-sign-off", "off"], home.dir, chat);
      expect(typed.status, typed.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
      const rows = readAuditShardEvents(home.dir).filter((row) => row.event === "LEAD_SIGN_OFF_SET");
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(["Message Id", "Person Words", "Person Reply"].map((name) => auditBlockField(row.block, name)), row.block)
          .toEqual([null, null, null]);
      }
    });

    test("turning it on with a message named that does not stand for it: on, with no words on the row", () => {
      const home = oneRepoTeams();
      const session = "t-unit-own-repo-sign-off-on-unproved";
      const chat = ownHome(personsChat(session));
      asks(home.dir, chat, session, "sign off each result yourself first");
      const unknown = "deadbeef";
      expect(listMessages(home.dir).map((message) => message.id)).not.toContain(unknown);
      const on = run(UNIT, ["lead-sign-off", "on", "--message", unknown], home.dir, chat);
      expect(on.status, on.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("on");
      const row = readAuditShardEvents(home.dir).findLast((entry) => entry.event === "LEAD_SIGN_OFF_SET")!;
      expect(["Message Id", "Person Words"].map((name) => auditBlockField(row.block, name))).toEqual([null, null]);
    });

    // A terminal an AI tool runs for its agent, or a shell that carries such a
    // tool's variable, is no terminal of the person's own: there the line says
    // where to ask, and a message the agent names still stands.
    const hostTerminal = (mark: Record<string, string>): NodeJS.ProcessEnv => {
      const env = ownHome({ ...ENV, AIDLC_TEST_CONFIG_TTY: "1", TERM_PROGRAM: "" });
      for (const key of Object.keys(env)) {
        if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) delete env[key];
      }
      for (const key of ["AIDLC_SKIP_HUMAN_PRESENCE_GUARD", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE"]) delete env[key];
      return { ...env, ...mark };
    };
    for (const [where, mark, host] of [
      ["a terminal VS Code runs", { TERM_PROGRAM: "vscode" }, "VS Code"],
      ["a shell that carries Claude Code's variable", { CLAUDECODE: "1" }, "Claude Code"],
    ] as const) {
      test(`in ${where}, turning it off with no message named says to ask in the ${host} chat, and turning it on is done`, () => {
        const home = signedOffOn();
        const terminal = hostTerminal(mark);
        const off = run(UNIT, ["lead-sign-off", "off"], home.dir, terminal);
        expect(off.status, off.out).not.toBe(0);
        expect(String(off.json?.error)).toBe(`To turn the lead's sign-off off, ask for it in your ${host} chat.`);
        expect(leadSignOff(home.dir)).toBe("on");
        expect(run(UNIT, ["lead-sign-off", "off"], home.dir, ownHome(ENV)).status).toBe(0);
        const on = run(UNIT, ["lead-sign-off", "on"], home.dir, terminal);
        expect(on.status, on.out).toBe(0);
        expect(leadSignOff(home.dir)).toBe("on");
      });
    }

    test("in a terminal VS Code runs, a message of the lead's the agent names still turns it off", () => {
      const home = signedOffOn();
      const session = "t-unit-own-repo-sign-off-off-host-named";
      const id = asks(home.dir, ownHome(personsChat(session)), session, "stop asking me to sign off each result");
      const off = run(UNIT, ["lead-sign-off", "off", "--message", id], home.dir, { ...hostTerminal({ TERM_PROGRAM: "vscode" }), AIDLC_SESSION_OVERRIDE: session });
      expect(off.status, off.out).toBe(0);
      expect(leadSignOff(home.dir)).toBe("off");
    });
  });
});

// A teammate who built their Unit with a setting the lead's plan has otherwise (set for their next work before the
// take, or changed during the build): the result they push says so, and the lead hears it where they judge the Unit.
describe("the lead sees the settings a Unit was built with that the plan has otherwise", () => {
  const says = (dir: string, session: string, words: string): void => {
    const said = hook(dir, personsChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
    expect(said.status, said.out).toBe(0);
  };
  const shown = (d: Record<string, unknown>): string => JSON.stringify(d).slice(0, 1500);
  // refunds built by alice, with each setting changed on her build before the push.
  const pushedWith = (home: ReturnType<typeof makeHome>, settings: string[]): void => {
    const alice = cloneOf(home.remote, "alice");
    builtHere(alice, "refunds", "refunds.ts");
    if (settings.length > 0) {
      const changed = run(UTILITY, ["config-change", ...settings], alice);
      expect(changed.status, changed.out).toBe(0);
    }
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
  };
  const resultOf = (home: ReturnType<typeof makeHome>): Record<string, unknown> =>
    (claimPayload(home.remote, fixtureIntentId8(home.dir, undefined, "default"), "refunds")?.result ?? {}) as Record<string, unknown>;

  test("the pushed result names the settings the build had otherwise, and the sign-off question says them", () => {
    const home = oneRepoTeams();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    pushedWith(home, ["--sensors", "off"]);
    expect(resultOf(home).own_settings).toEqual({ Sensors: "off" });
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-settings-signoff";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe("refunds came back from alice: the repo merged. alice built it with sensors off, " +
      "even though your plan has them on. Sign it off?");
  });

  test("several settings are said in one sentence in the sign-off question", () => {
    const home = oneRepoTeams();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    pushedWith(home, ["--sensors", "off", "--learnings", "off"]);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-settings-several";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe("refunds came back from alice: the repo merged. alice built it with sensors off and " +
      "learnings off, even though your plan has them set differently. Sign it off?");
  });

  const SAID_OFF = "alice built refunds with sensors off, even though your plan has them on. It is your call whether refunds is fine as it is.";
  const stepIn = (home: ReturnType<typeof makeHome>, session: string, words: string): Record<string, unknown> => {
    says(home.dir, session, words);
    return next(home.dir, personsChat(session));
  };
  const timesSaid = (step: Record<string, unknown>): number => JSON.stringify(step).split(SAID_OFF).length - 1;

  test("with the sign-off off, the lead hears it once in each chat and with the merge, then no more", () => {
    const home = oneRepoTeams();
    pushedWith(home, ["--sensors", "off"]);
    const first = stepIn(home, "t-unit-own-settings-said-once", "/aidlc");
    expect(timesSaid(first), shown(first)).toBe(1);
    const again = stepIn(home, "t-unit-own-settings-said-once", "carry on");
    expect(timesSaid(again), shown(again)).toBe(0);
    const second = stepIn(home, "t-unit-own-settings-second-chat", "/aidlc");
    expect(timesSaid(second), shown(second)).toBe(1);
    mergeOnHost(home.remote, "refunds", "merge");
    // The step that finds the merge says it once more, beside the merge; after that the Unit is done.
    const third = stepIn(home, "t-unit-own-settings-third-chat", "/aidlc");
    expect(timesSaid(third), shown(third)).toBe(1);
    const fourth = stepIn(home, "t-unit-own-settings-fourth-chat", "/aidlc");
    expect(timesSaid(fourth), shown(fourth)).toBe(0);
  });

  test("with the sign-off off, a Unit merged before the lead looks is said once, with its merge", () => {
    const home = oneRepoTeams();
    pushedWith(home, ["--sensors", "off"]);
    mergeOnHost(home.remote, "refunds", "merge");
    const first = stepIn(home, "t-unit-own-settings-merged-first", "/aidlc");
    expect(timesSaid(first), shown(first)).toBe(1);
    const later = stepIn(home, "t-unit-own-settings-merged-later", "/aidlc");
    expect(timesSaid(later), shown(later)).toBe(0);
  });

  test("a push with nothing set otherwise carries no such field, and the sign-off question is as before", () => {
    const home = oneRepoTeams();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    pushedWith(home, []);
    expect(Object.hasOwn(resultOf(home), "own_settings")).toBe(false);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-settings-none";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe("refunds came back from alice: the repo merged. Sign it off?");
  });

  test("a name or a value the lead's side does not know is never said, and nothing fails on it", () => {
    const plan = { Sensors: "on", "Guard Policy": "strict", Depth: "Standard" };
    expect(unitTool.ownSettingsSaid({ Sensors: "off", Colour: "red", "Guard Policy": "maybe `rm`", Depth: "Minimal\"; x" }, plan))
      .toEqual([{ name: "sensors", now: "off", was: "on" }]);
    for (const odd of [null, "Sensors: off", ["Sensors", "off"], { Sensors: 1 }, { Sensors: { now: "off" } }]) {
      expect(unitTool.ownSettingsSaid(odd, plan)).toEqual([]);
    }
  });

  // The lead's plan with Guard Policy strict, so every check is on by the plan: shared again after the lead sets it.
  const strictPlan = (): ReturnType<typeof makeHome> => {
    const home = oneRepoTeams();
    const strict = run(UTILITY, ["config-change", "--guard-policy", "strict"], home.dir);
    expect(strict.status, strict.out).toBe(0);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    return home;
  };

  test("a check switched off on the build is in the pushed result and said in the sign-off question", () => {
    const home = strictPlan();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    pushedWith(home, ["--guard.review-freeze", "off"]);
    expect(resultOf(home).own_settings).toEqual({ "Guards Off": "review-freeze" });
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-settings-check-signoff";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe("refunds came back from alice: the repo merged. alice built it with the review " +
      "freeze check off, even though your plan has it on. Sign it off?");
  });

  test("a check switched off on the build is said once with the sign-off off", () => {
    const home = strictPlan();
    pushedWith(home, ["--guard.review-freeze", "off"]);
    const session = "t-unit-own-settings-check-once";
    const line = "alice built refunds with the review freeze check off, even though your plan has it on. It is your call " +
      "whether refunds is fine as it is.";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, personsChat(session));
    expect(JSON.stringify(first).split(line).length - 1, shown(first)).toBe(1);
    says(home.dir, session, "carry on");
    expect(JSON.stringify(next(home.dir, personsChat(session)))).not.toContain(line);
  });

  test("a check the plan's Guard Policy already has off is not listed in the pushed result", () => {
    // The fixture's plan runs Guard Policy off, which has the review freeze check off already. The build runs strict and
    // has the check on its own off list, so only its Guard Policy is the plan's other way.
    const home = oneRepoTeams();
    const alice = cloneOf(home.remote, "alice");
    const record = builtHere(alice, "refunds", "refunds.ts");
    for (const settings of [["--guard-policy", "strict"], ["--guard.review-freeze", "off"]]) {
      const changed = run(UTILITY, ["config-change", ...settings], alice);
      expect(changed.status, changed.out).toBe(0);
    }
    expect(getField(readFileSync(join(record, "aidlc-state.md"), "utf-8"), "Guards Off") ?? "").toContain("review-freeze");
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(resultOf(home).own_settings).toEqual({ "Guard Policy": "strict" });
  });

  test("reviews built at the level the scope runs them, where the plan has a class, are in the pushed result and said", () => {
    const home = oneRepoTeams();
    const advisory = run(UTILITY, ["config-change", "--review", "advisory"], home.dir);
    expect(advisory.status, advisory.out).toBe(0);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    // The feature scope runs the reviews adversarial with no class of its own, so the build's setter clears the plan's.
    pushedWith(home, ["--review", "adversarial"]);
    expect(resultOf(home).own_settings).toEqual({ "Review Override": "adversarial" });
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "t-unit-own-settings-reviews";
    says(home.dir, session, "/aidlc");
    const ask = next(home.dir, personsChat(session));
    expect(ask.question, shown(ask)).toBe("refunds came back from alice: the repo merged. alice built it with the reviews set " +
      "to adversarial, even though your plan has them set to advisory. Sign it off?");
  });

  test("a check name the lead's side does not know is never said, and nothing fails on it", () => {
    const named = (fence: string): string => `${fence.replaceAll("-", " ")} check`;
    const plan = { "Guard Policy": "strict" };
    expect(unitTool.ownSettingsSaid({ "Guards Off": "review-freeze, no-such-check, `rm`" }, plan, named))
      .toEqual([{ name: "the review freeze check", now: "off", was: "on" }]);
    // A check the plan's own Guard Policy already has off is not said either, whatever the result lists.
    expect(unitTool.ownSettingsSaid({ "Guards Off": "review-freeze" }, { "Guard Policy": "off" }, named)).toEqual([]);
    expect(unitTool.ownSettingsSaid({ "Guards Off": 7, "Guards On": ["review-freeze"] }, plan, named)).toEqual([]);
  });

  test("one Guard Policy, one level, a review class and a level among several are each said as the lead reads them", () => {
    const words = (own: Array<{ name: string; now: string; was: string }>): string => unitTool.ownSettingsWords(own, "alice", "it");
    expect(words([{ name: "Guard Policy", now: "relaxed", was: "strict" }]))
      .toBe("alice built it with Guard Policy relaxed, even though your plan has it strict.");
    expect(words([{ name: "depth", now: "minimal", was: "standard" }]))
      .toBe("alice built it with depth set to minimal, even though your plan has it set to standard.");
    expect(words([{ name: "the reviews", now: "advisory", was: "adversarial" }]))
      .toBe("alice built it with the reviews set to advisory, even though your plan has them set to adversarial.");
    expect(words([{ name: "the reviews", now: "off", was: "advisory" }]))
      .toBe("alice built it with the reviews off, even though your plan has them set to advisory.");
    expect(words([{ name: "the reviews", now: "advisory", was: "off" }]))
      .toBe("alice built it with the reviews set to advisory, even though your plan has them off.");
    expect(words([{ name: "the reviews", now: "off", was: "" }]))
      .toBe("alice built it with the reviews off, even though your plan has them set differently.");
    expect(words([{ name: "sensors", now: "off", was: "on" }, { name: "depth", now: "minimal", was: "standard" }]))
      .toBe("alice built it with sensors off and depth set to minimal, even though your plan has them set differently.");
  });
});
