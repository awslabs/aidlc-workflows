// covers: subcommand:aidlc-orchestrate:team-board, function:unitBoardRows, function:teamHomeBoardText
//
// A Unit the lead builds here on the workspace's own repository, after the plan
// is shared, reads not in main until its code is there and done once it is (a
// file of it changed here and in no commit holds it back until the plan says it
// done), and the lead's next step says it done on the plan, after the work's
// end too, whatever else is held. The lead is asked once to commit and push it.
// Once the plan is closed and the Unit is in the branch the work merges into, as
// the lead's checkout has it, the end of the work says so after its own line.
// These cases are a file of their own, apart from t-unit-board.test.ts: on
// Windows they take about an hour, and the two together ran past the CI's
// per-file ceiling.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearEngineAskMark } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { teamHandoverMarkName } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { fixtureIntentId8, REPO_ROOT, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript } from "../harness/scope-run.ts";
import { builtHere } from "../harness/own-repo-teams.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneOf,
  ENV,
  finishBuild,
  git,
  GIT_ENV,
  homeState,
  hook,
  makeHome,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  run,
  STATE,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

function teamBoard(dir: string): string {
  const looked = run(ORCH, ["team-board"], dir);
  expect(looked.status, looked.out).toBe(0);
  return looked.out;
}

// Work on the workspace's own repository: a Unit the lead builds here after
// sharing the plan is done in the plan only once its code is in main, so the
// Units that wait on it are not offered before then.
describe("a Unit the lead builds here after the share, on the workspace's own repository", () => {
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
  const OFFER = "refunds is built on your computer but is not in main yet, so nobody can start reporting.";
  // `before` runs once the plan is shared, before the Unit is assigned here; `dependencies` replaces UNITS and
  // `state` the work's record. `toEnd` lets the walk go on to the work's end.
  function builtHereAfterShare(
    here = "refunds",
    options: { dependencies?: string; state?: string; before?: (home: ReturnType<typeof makeHome>) => void } = {},
  ): { home: ReturnType<typeof makeHome>; last: Directive; agent: AgentStandIn; person: PersonScript; toEnd: () => void } {
    const home = makeHome({ repos: {}, dependencies: options.dependencies ?? UNITS, ...(options.state === undefined ? {} : { state: options.state }) });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    const path = seededStateFile(home.dir);
    const state = readFileSync(path, "utf-8");
    if (!state.includes("- **Home Location**:")) {
      writeFileSync(path, state.replace("## Runtime State\n", `## Runtime State\n- **Home Location**: ${home.remote}\n`));
    }
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    options.before?.(home);
    expect(run(UNIT, ["assign", "--here", here], home.dir).status).toBe(0);
    cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
    const host = hostFor("claude", home.dir, GIT_ENV);
    const person = new PersonScript(host);
    let last: Directive | undefined;
    let toEnd = false;
    const agent = new AgentStandIn(host, person, {
      units: ["refunds", "checkout-ui", "reporting"],
      codeRepo: () => undefined,
      until: (d: Directive) => {
        last = d;
        if (toEnd) return d.kind === "done";
        return (d.kind === "print" && d.board_note !== undefined) ||
          (d.kind === "ask" && (String(d.question).startsWith(OFFER) || / built on your computer but /.test(String(d.question)) ||
            / does not have .* yet\. Bring it up to date /.test(String(d.question))));
      },
    });
    host.sessionStart("startup");
    person.say("/aidlc");
    agent.drive(agent.next());
    return { home, last: last!, agent, person, toEnd: () => { toEnd = true; } };
  }
  const planWord = (home: ReturnType<typeof makeHome>): Record<string, unknown> | undefined =>
    (JSON.parse(git(home.remote, ["show", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}:plan.json`])) as {
      units: Array<{ name: string; word: Record<string, unknown> }>;
    }).units.find((entry) => entry.name === "refunds")?.word;

  test("its row, the row of the Unit waiting on it and a teammate's offer say it is not in main yet, and the lead is offered once to put it there", () => {
    const { home, last } = builtHereAfterShare();
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("ask");
    expect(String(last.question)).toStartWith(`${OFFER} Do you want me to commit its 2 changed files (including the new ` +
      "src/refunds.ts and test/refunds.test.ts) and AI-DLC's notes on the work, with the commit message below, and push them? " +
      "I can push them to a branch of their own, so you can open a pull request, or straight to main.\n\n");
    const choices = last.choices as Array<{ label: string; detail?: string; command?: string }>;
    expect(choices.map((choice) => choice.label.replace(" (Recommended)", "")).sort()).toEqual([
      "Not now", "Push refunds straight to main", "Push refunds to its own branch for a pull request",
    ]);
    expect(choices.at(-1)).toMatchObject({ label: "Not now", detail: "Nothing is pushed; refunds stays on your computer until you say." });
    const board = run(ORCH, ["team-board"], home.dir).out;
    expect(board).toContain("- refunds, here: built, but not in main yet, so reporting is waiting for it\n");
    expect(board).toContain("- reporting, waiting: can be taken once refunds is in main");
    expect(planWord(home)?.done).toBeUndefined();
    const theirs = next(cloneOf(home.remote, "bea"), { ...ENV, AIDLC_SESSION_OVERRIDE: "bea-chat" });
    expect(String(theirs.question), JSON.stringify(theirs).slice(0, 600)).toContain("reporting is waiting for refunds.");
    expect(String(theirs.question)).not.toMatch(/You can start[^.]*\breporting\b/);
    // Asked once: the lead's next step after it is the board.
    expect(String(next(home.dir).question ?? "")).not.toStartWith(OFFER);
    // On a branch of the lead's own the share pushes nothing, so the offer is not made there.
    clearEngineAskMark(home.dir, teamHandoverMarkName("share", "code-refunds"));
    git(home.dir, ["switch", "-q", "-c", "lead-notes"]);
    expect(String(next(home.dir).question ?? "")).not.toStartWith(OFFER);
  });

  // A live run (Claude Code, Linux): with nothing waiting on the lead's own Unit,
  // nothing offered its code, the work ended with it on the lead's computer, and
  // the question before Build and Test said every Unit was merged.
  const CHECKOUT_UI = "checkout-ui is built on your computer but is not in main yet. Do you want me to commit its ";
  const labels = (d: Directive): string[] =>
    (d.choices as Array<{ label: string }>).map((choice) => choice.label.replace(" (Recommended)", "")).sort();
  // refunds taken, built and pushed by a teammate and merged at origin, and the lead's next step records it, before
  // the lead builds checkout-ui here: the lead's main does not have refunds.
  const refundsMergedFirst = (home: ReturnType<typeof makeHome>): void => {
    const bea = cloneOf(home.remote, "bea");
    finishBuild(builtHere(bea, "refunds", "refunds.ts"));
    const pushed = run(UNIT, ["push"], bea);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(home.remote, git(bea, ["branch", "--show-current"]), "merge");
    next(home.dir);
  };
  const TWO = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n```\n";

  test("with nothing waiting on it, the lead is offered once to commit and push it, in the same words without what waits", () => {
    const { home, last } = builtHereAfterShare("checkout-ui");
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("ask");
    expect(String(last.question)).toStartWith(CHECKOUT_UI);
    expect(String(last.question)).toContain("and push them? I can push them to a branch of their own, so you can open a pull request, " +
      "or straight to main.\n\n");
    expect(String(last.question)).not.toContain("nobody can start");
    expect(labels(last)).toEqual(["Not now", "Push checkout-ui straight to main", "Push checkout-ui to its own branch for a pull request"]);
    expect(String(next(home.dir).question ?? "")).not.toStartWith(CHECKOUT_UI);
  });

  test("with two Units the lead keeps here and nothing waiting on either, the question comes once, after the second, and once both are pushed straight to main the work's end names both in the branch they are on", () => {
    const { home, last, agent, toEnd } = builtHereAfterShare("refunds,checkout-ui", { dependencies: TWO, state: endsAfterBuildAndTest() });
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("ask");
    expect(String(last.question)).toStartWith("refunds and checkout-ui are built on your computer but are not in main yet. Do you want me to commit their ");
    expect(labels(last)).toEqual(["Not now", "Push refunds and checkout-ui straight to main", "Push refunds and checkout-ui to their own branch for a pull request"]);
    const board = run(ORCH, ["team-board"], home.dir).out;
    expect(board).toContain("- refunds, here: built, but not in main yet");
    expect(board).toContain("- checkout-ui, here: built, but not in main yet");
    // The lead's pick, "Push refunds and checkout-ui straight to main": its command, as the agent runs it, then on to the end.
    toEnd();
    const straight = (last.choices as Array<{ label: string; command?: string }>)
      .find((choice) => choice.label.startsWith("Push refunds and checkout-ui straight to main"));
    const pushed = spawnSync("bash", ["-c", bashLine(straight!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(pushed.status, `${pushed.stdout}${pushed.stderr}`).toBe(0);
    const end = agent.drive(agent.next());
    expect([end.kind, end.narration], JSON.stringify(end).slice(0, 900))
      .toEqual(["done", `${END} refunds and checkout-ui are in main, the branch you're on.`]);
  });

  test("with a teammate's Unit merged at origin first, the question offers its own branch only", () => {
    const { last } = builtHereAfterShare("checkout-ui", { before: refundsMergedFirst });
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("ask");
    expect(String(last.question)).toStartWith(CHECKOUT_UI);
    expect(String(last.question)).toContain("and push them? I can push them to a branch of their own, so you can open a pull request.\n\n");
    expect(labels(last)).toEqual(["Not now", "Push checkout-ui to its own branch for a pull request"]);
  });

  test("with a Unit built here that is not in main, the catch-up question does not say every Unit is merged", () => {
    const { home, last } = builtHereAfterShare("checkout-ui", { dependencies: TWO, before: refundsMergedFirst });
    expect(String(last.question), JSON.stringify(last).slice(0, 600)).toStartWith(CHECKOUT_UI);
    // Not now: the next step is the question before Build and Test.
    const asked = next(home.dir);
    expect(asked.question, JSON.stringify(asked).slice(0, 600)).toBe(
      "Your main does not have refunds yet. Bring it up to date with origin/main first, so Build and Test runs on the merged code?");
  });

  test("on its pull request's branch, before the merge, every look of the lead's shows the board, and a teammate's Unit is never said to wait on it", () => {
    const { home, last } = builtHereAfterShare();
    const byPullRequest = (last.choices as Array<{ label: string; command?: string }>)
      .find((choice) => choice.label.startsWith("Push refunds to its own branch for a pull request"));
    const ran = spawnSync("bash", ["-c", bashLine(byPullRequest!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
    const branch = git(home.dir, ["branch", "--show-current"]);
    expect(branch).not.toBe("main");
    const ROWS = ["- refunds, here: built, but not in main yet, so reporting is waiting for it", "- reporting, waiting: can be taken once refunds is in main"];
    const status = run(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts"), ["engine", "status"], home.dir);
    expect(status.status, status.out).toBe(0);
    // The lead's own look, in the chat that built it: their line through the prompt hook, then the entry step.
    const chat = "scope-run-session-1";
    expect(hook(home.dir, personsChat(chat), { hook_event_name: "UserPromptSubmit", session_id: chat, prompt: "/aidlc" }).status).toBe(0);
    const step = next(home.dir, personsChat(chat), ["--entry"]);
    for (const [look, text] of [["board", teamBoard(home.dir)], ["status", status.out], ["step", String(step.narration ?? step.message ?? "")]] as const) {
      for (const row of ROWS) expect(text, `${look}: ${text.slice(0, 600)}`).toContain(row);
      expect(text, look).not.toContain("The other Units wait on");
    }
    // A teammate takes checkout-ui, which does not wait on refunds: nothing says it does.
    const bea = cloneOf(home.remote, "bea");
    const took = run(UNIT, ["take", "checkout-ui", "--plan", fixtureIntentId8(home.dir), "--from", home.remote], bea, { ...ENV, AIDLC_SESSION_OVERRIDE: "bea-chat" });
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice ?? took.out)).not.toContain("refunds");
    const after = teamBoard(home.dir);
    expect(after).toMatch(/- checkout-ui[^\n]*taken by bea/);
    expect(after).not.toContain("The other Units wait on");
    // The way on stays: once its pull request is merged, the lead is asked back to main.
    mergeOnHost(home.remote, branch, "merge");
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(String(next(home.dir, ENV, [], ORCH, { lookAgain: false }).question)).toBe("refunds's code is in main now. Want me to switch you back to main?");
  });

  test("on its pull request's branch, with a second Unit the lead keeps here, nothing more is started there: her step is the board", () => {
    const { home, last } = builtHereAfterShare("refunds,checkout-ui");
    expect(String(last.question), JSON.stringify(last).slice(0, 400)).toContain(" built on your computer but ");
    const byPullRequest = (last.choices as Array<{ label: string; command?: string }>).find((choice) => choice.label.includes("pull request"));
    const ran = spawnSync("bash", ["-c", bashLine(byPullRequest!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
    const branch = git(home.dir, ["branch", "--show-current"]);
    const step = next(home.dir);
    expect(step.kind, JSON.stringify(step).slice(0, 600)).toBe("print");
    expect(String(step.narration)).toContain("- refunds, here: built, but not in main yet, so reporting is waiting for it");
    expect(JSON.stringify(step)).not.toContain("Now working on checkout-ui");
    expect(git(home.dir, ["branch", "--show-current"])).toBe(branch);
  });

  test("its code committed on main by a push main refused, and the branch offered and put off: the line and the agent's command stay", () => {
    const { home, last } = builtHereAfterShare();
    const refuse = join(home.remote, "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\nwhile read old new ref; do [ \"$ref\" = refs/heads/main ] && { echo 'main takes pull requests only' >&2; exit 1; }; done\nexit 0\n");
    chmodSync(refuse, 0o755);
    const straight = (last.choices as Array<{ label: string; command?: string }>).find((choice) => choice.label.startsWith("Push refunds straight to main"));
    const pushed = spawnSync("bash", ["-c", bashLine(straight!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    // The plan is shared and the code built here is what main still lacks.
    expect(String(JSON.parse(pushed.stdout.trim().split("\n").at(-1) ?? "{}").notice), pushed.stdout).toMatch(
      /^The plan is shared in \S+, and origin takes no direct push to main \(main takes pull requests only \(pre-receive hook declined\)\), so refunds's code is not in main yet\.$/,
    );
    expect(git(home.dir, ["branch", "--show-current"])).toBe("main");
    const offered = next(home.dir);
    expect(String(offered.question), JSON.stringify(offered).slice(0, 600)).toStartWith("Want me to put refunds's code on its own branch and push that");
    const line = next(home.dir);
    expect(String(line.narration), JSON.stringify(line).slice(0, 600)).toBe(
      "refunds's code is committed here and not pushed yet: say when you want me to put it on its own branch and push that.");
    expect(String(line.board_note)).toContain("unit share --branch --plan");
  });

  test("its pull request way puts its code and AI-DLC's notes on a branch of their own; once that is in main, the plan says it done and reporting opens", () => {
    const { home, last } = builtHereAfterShare();
    const byPullRequest = (last.choices as Array<{ label: string; command?: string }>)
      .find((choice) => choice.label.startsWith("Push refunds to its own branch for a pull request"));
    expect(byPullRequest?.command, JSON.stringify(last.choices)).toBeString();
    const ran = spawnSync("bash", ["-c", bashLine(byPullRequest!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
    const branch = git(home.dir, ["branch", "--show-current"]);
    expect(branch).not.toBe("main");
    expect(git(home.remote, ["show", `refs/heads/${branch}:src/refunds.ts`])).toBe(readFileSync(join(home.dir, "src", "refunds.ts"), "utf-8").trim());
    expect(spawnSync("git", ["cat-file", "-e", "refs/heads/main:src/refunds.ts"], { cwd: home.remote }).status).not.toBe(0);
    mergeOnHost(home.remote, branch, "merge");
    git(home.dir, ["fetch", "-q", "origin"]);
    // The lead is asked back to main first, and says yes; then the board.
    const back = next(home.dir, ENV, [], ORCH, { lookAgain: false });
    expect(String(back.question)).toBe("refunds's code is in main now. Want me to switch you back to main?");
    const yes = (back.choices as Array<{ label: string; command?: string }>).find((choice) => choice.label === "Switch back to main");
    const switched = spawnSync("bash", ["-c", bashLine(yes!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(switched.status, `${switched.stdout}${switched.stderr}`).toBe(0);
    next(home.dir);
    expect(planWord(home)?.done).toBe(true);
    expect(run(ORCH, ["team-board"], home.dir).out).toContain("- refunds, here: done\n");
    const theirs = next(cloneOf(home.remote, "cara"), { ...ENV, AIDLC_SESSION_OVERRIDE: "cara-chat" });
    expect(String(theirs.question), JSON.stringify(theirs).slice(0, 600)).toMatch(/You can start[^.]*\breporting\b/);
  });

  // The plan's one Unit, built here: no Unit is held by a team, left for one to take or waiting on it, and the work
  // ends at Build and Test. The lead's chat is driven past the push question after its gate (Not now) to Build and
  // Test's step, or to the end; `goOn` lets a drive stopped at Build and Test carry on to the end.
  const ALONE = "# Unit dependencies\n\n```yaml\nunits:\n  - name: refunds\n    kind: service\n    depends_on: []\n```\n";
  const D = String.fromCharCode(0x2014);
  const OPERATION = ["deployment-pipeline", "environment-provisioning", "deployment-execution", "observability-setup", "incident-response",
    "performance-validation", "feedback-optimization"];
  // The work's record with the stages after Build and Test skipped, so a walk reaches the work's end.
  const endsAfterBuildAndTest = (): string => homeState()
    .replace(/^- \[ \] (nfr-requirements|nfr-design|infrastructure-design) (\S+) EXECUTE$/gm, "- [ ] $1 $2 SKIP")
    .replace(/^(- \[ \] build-and-test .*)$/m, `$1\n- [ ] ci-pipeline ${D} SKIP\n\n### OPERATION PHASE\n${OPERATION.map((stage) => `- [ ] ${stage} ${D} SKIP`).join("\n")}`);
  // `tracked`: refunds's two files are in main before it is built, so its build edits files git tracks, and the
  // edit is left on disk, staged, or committed here and not pushed.
  function builtHereAlone(to: "build-and-test" | "end", tracked?: "edited" | "staged" | "committed"):
    { home: ReturnType<typeof makeHome>; agent: AgentStandIn; last: Directive; goOn: () => void } {
    const home = makeHome({ repos: {}, dependencies: ALONE, state: endsAfterBuildAndTest() });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    const path = seededStateFile(home.dir);
    const seeded = readFileSync(path, "utf-8");
    if (!seeded.includes("- **Home Location**:")) {
      writeFileSync(path, seeded.replace("## Runtime State\n", `## Runtime State\n- **Home Location**: ${home.remote}\n`));
    }
    if (tracked !== undefined) {
      mkdirSync(join(home.dir, "src"), { recursive: true });
      mkdirSync(join(home.dir, "test"), { recursive: true });
      writeFileSync(join(home.dir, "src", "refunds.ts"), "export const refunds = (): number => 0;\n");
      writeFileSync(join(home.dir, "test", "refunds.test.ts"), "// refunds: no test yet\n");
    }
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(run(UNIT, ["assign", "--here", "refunds"], home.dir).status).toBe(0);
    cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
    const host = hostFor("claude", home.dir, GIT_ENV);
    const person = new PersonScript(host);
    let stop = to === "build-and-test";
    const agent = new AgentStandIn(host, person, {
      units: ["refunds"],
      codeRepo: () => undefined,
      until: (d: Directive) => (d.kind === "ask" && d.ask_type === "team-handover") ||
        (stop && d.kind === "run-stage" && d.stage === "build-and-test"),
      onCode: () => {
        if (tracked === "staged" || tracked === "committed") git(home.dir, ["add", "src/refunds.ts", "test/refunds.test.ts"]);
        if (tracked === "committed") git(home.dir, ["commit", "-q", "-m", "refunds"]);
        return [];
      },
    });
    host.sessionStart("startup");
    person.say("/aidlc");
    let last = agent.drive(agent.next());
    // Nothing waits on refunds, so right after its gate the lead is asked once to commit and push it; Not now keeps
    // its code here, as each case has it.
    if (last.kind === "ask" && last.ask_type === "team-handover") {
      expect(String(last.question), JSON.stringify(last).slice(0, 600)).toStartWith("refunds is built on your computer but is not in main yet.");
      const choices = (last.choices as Array<{ label: string }>).map((choice) => choice.label);
      person.pick(String(last.question), choices, "Not now");
      last = agent.drive(agent.next());
    }
    return { home, agent, last, goOn: () => { stop = false; } };
  }
  // The lead's yes to putting their work in main: everything here committed and pushed, as the agent does it by hand.
  function pushMain(home: ReturnType<typeof makeHome>): void {
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "refunds"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(git(home.remote, ["show", "refs/heads/main:src/refunds.ts"])).toBe(readFileSync(join(home.dir, "src", "refunds.ts"), "utf-8").trim());
  }
  const END = "That is everything on the plan. Your work is finished and written up.";
  const IN_MAIN = "refunds is in main, the branch you're on.";
  const planClosed = (home: ReturnType<typeof makeHome>): unknown =>
    (JSON.parse(git(home.remote, ["show", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}:plan.json`])) as { closed?: unknown }).closed;
  const noticesOf = (step: Directive): unknown => step.change_notices ?? [];

  test("with no other Unit held anywhere, its code pushed to main: team-board and status read it done at once, and the look writes nothing", () => {
    const { home, last } = builtHereAlone("build-and-test");
    expect(last.stage, JSON.stringify(last).slice(0, 600)).toBe("build-and-test");
    expect(teamBoard(home.dir)).toContain("- refunds, here: built, but not in main yet\n");
    pushMain(home);
    const status = run(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts"), ["engine", "status"], home.dir);
    expect(status.status, status.out).toBe(0);
    for (const [look, text] of [["board", teamBoard(home.dir)], ["status", status.out]] as const) {
      expect(text, `${look}: ${text.slice(0, 800)}`).toContain("- refunds, here: done\n");
      expect(text, look).not.toContain("not in main yet");
    }
    expect(planWord(home)?.done).toBeUndefined();
  });

  test("pushed before Build and Test with nothing held elsewhere: the plan closes with it done, and the end says it is in main, the branch they are on, only once the plan says closed", () => {
    const { home, agent, last, goOn } = builtHereAlone("build-and-test");
    pushMain(home);
    // The lead's next step writes refunds done; then the plan's repository takes no plan write: the work ends with
    // it done and the plan not closed yet.
    next(home.dir);
    expect(planWord(home)?.done).toBe(true);
    const refuse = join(home.remote, "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/aidlc/plans/*) echo 'plans are closed today' >&2; exit 1;; esac; done\nexit 0\n");
    chmodSync(refuse, 0o755);
    goOn();
    const ended = agent.drive(last);
    expect(ended.kind, JSON.stringify(ended).slice(0, 600)).toBe("done");
    expect(planClosed(home)).toBeUndefined();
    expect(JSON.stringify(ended)).not.toContain(IN_MAIN);
    writeFileSync(refuse, "#!/bin/sh\nexit 0\n");
    const end = next(home.dir);
    expect([end.kind, end.narration], JSON.stringify(end).slice(0, 900)).toEqual(["done", `${END} ${IN_MAIN}`]);
    expect(planClosed(home)).toBeDefined();
    expect(planWord(home)?.done).toBe(true);
    expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
  });

  // On this one walk the end says the Unit is in the branch only while every part of that is so: not before its code
  // reaches main, not on another branch or a detached checkout, not while main here has a commit of it the remote
  // lacks, not once its files are gone from here; never to a teammate, nor on the board or in status.
  test("pushed after the work finished and the plan closed: the lead's next step says it done on the plan, the plan stays closed, and the end says it is in main, the branch they are on, only while their checkout has it there", () => {
    const { home, last } = builtHereAlone("end");
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("done");
    const closed = planClosed(home);
    expect(closed).toBeDefined();
    expect(planWord(home)?.done).toBeUndefined();
    const before = next(home.dir);
    expect(before.narration).toBe(END);
    pushMain(home);
    // The plan's repository takes no plan write at first: refunds is in main, and not done on the plan yet.
    const refuse = join(home.remote, "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/aidlc/plans/*) echo 'plans are closed today' >&2; exit 1;; esac; done\nexit 0\n");
    chmodSync(refuse, 0o755);
    const held = next(home.dir);
    expect(planWord(home)?.done).toBeUndefined();
    expect(JSON.stringify(held), JSON.stringify(held).slice(0, 900)).not.toContain(IN_MAIN);
    writeFileSync(refuse, "#!/bin/sh\nexit 0\n");
    const after = next(home.dir);
    expect(planWord(home)?.done).toBe(true);
    expect(planClosed(home)).toEqual(closed);
    expect(after.narration).toBe(`${END} ${IN_MAIN}`);
    expect(noticesOf(after as Directive)).toEqual(noticesOf(before as Directive));
    expect(next(home.dir).narration).toBe(`${END} ${IN_MAIN}`);
    expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
    const endHere = (): string => JSON.stringify(next(home.dir));
    git(home.dir, ["switch", "-q", "-c", "lead-notes"]);
    expect(endHere()).not.toContain(IN_MAIN);
    git(home.dir, ["switch", "-q", "--detach", "main"]);
    expect(endHere()).not.toContain(IN_MAIN);
    git(home.dir, ["switch", "-q", "main"]);
    expect(next(home.dir).narration).toBe(`${END} ${IN_MAIN}`);
    writeFileSync(join(home.dir, "src", "refunds.ts"), "export const refunds = (): number => 1;\n");
    git(home.dir, ["commit", "-q", "-am", "refunds, later"]);
    expect(endHere()).not.toContain(IN_MAIN);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(next(home.dir).narration).toBe(`${END} ${IN_MAIN}`);
    // A file of refunds that the remote's main lacks: one more in its Code Generation record, committed here only.
    const record = join(seededRecordDir(home.dir), "construction", "refunds", "code-generation", "source-manifest.json");
    const written = JSON.parse(readFileSync(record, "utf-8")) as { writes: Array<{ path: string }> };
    writeFileSync(join(home.dir, "src", "refunds-more.ts"), "export const more = 1;\n");
    writeFileSync(record, `${JSON.stringify({ ...written, writes: [...written.writes, { path: "src/refunds-more.ts" }] }, null, 2)}\n`);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "refunds, one more file"]);
    expect(endHere()).not.toContain(IN_MAIN);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(next(home.dir).narration).toBe(`${END} ${IN_MAIN}`);
    const cara = cloneOf(home.remote, "cara");
    const asCara = { ...ENV, AIDLC_SESSION_OVERRIDE: "cara" };
    expect(JSON.stringify(next(cara, asCara))).not.toContain("the branch you're on");
    expect(JSON.stringify(next(cara, asCara, ["--units"]))).not.toContain("the branch you're on");
    const status = run(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts"), ["engine", "status"], home.dir);
    expect(`${teamBoard(home.dir)}${status.out}`).not.toContain("the branch you're on");
    // Every file refunds wrote, as its Code Generation record lists them, removed here.
    const manifest = JSON.parse(readFileSync(join(seededRecordDir(home.dir), "construction", "refunds", "code-generation", "source-manifest.json"), "utf-8")) as
      { writes: Array<{ path: string }> };
    git(home.dir, ["rm", "-q", "--", ...manifest.writes.map((write) => write.path)]);
    git(home.dir, ["commit", "-q", "-m", "refunds removed"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(endHere()).not.toContain(IN_MAIN);
  });

  for (const tracked of ["edited", "staged", "committed"] as const) {
    test(`its build edits files git tracks, ${tracked === "committed" ? "committed here and not pushed" : `the edit ${tracked} and not committed`}: the plan never says it done and the board says it is not in main yet`, () => {
      const { home, last } = builtHereAlone("end", tracked);
      expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("done");
      expect(git(home.dir, ["show", "HEAD:src/refunds.ts"]) === readFileSync(join(home.dir, "src", "refunds.ts"), "utf-8").trim()).toBe(tracked === "committed");
      next(home.dir);
      expect(planWord(home)?.done).toBeUndefined();
      expect(teamBoard(home.dir)).toContain("- refunds, here: built, but not in main yet\n");
      pushMain(home);
      next(home.dir);
      expect(planWord(home)?.done).toBe(true);
      expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
    });
  }

  test("a file of a Unit already done on the plan changed here and not committed: no offer to put it in main, and its row still reads done", () => {
    const { home, last } = builtHereAfterShare();
    const straight = (last.choices as Array<{ label: string; command?: string }>).find((choice) => choice.label.startsWith("Push refunds straight to main"));
    const pushed = spawnSync("bash", ["-c", bashLine(straight!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(pushed.status, `${pushed.stdout}${pushed.stderr}`).toBe(0);
    next(home.dir);
    expect(planWord(home)?.done).toBe(true);
    // Later work on the same file, as a second Unit built here would make it.
    writeFileSync(join(home.dir, "src", "refunds.ts"), `${readFileSync(join(home.dir, "src", "refunds.ts"), "utf-8")}// later work\n`);
    clearEngineAskMark(home.dir, teamHandoverMarkName("share", "code-refunds"));
    expect(String(next(home.dir).question ?? "")).not.toStartWith(OFFER);
    expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
  });
});
