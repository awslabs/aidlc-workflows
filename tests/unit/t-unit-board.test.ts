// covers: subcommand:aidlc-orchestrate:team-board, function:unitBoardRows, function:teamHomeBoardText, function:unitProgressStanding, function:unitTakeLook, function:checkTeamResults, function:claimsOpenAtPlanChange
//
// The board at the lead's project says only what the record says (#2410, the
// board). A Unit the lead's project builds reads where it stands in the Unit
// Progress the step derived: done once it is through its gate, waiting for the
// lead's approval while its gate is open (a Unit built before teams were
// chosen too), and waiting only on a Unit that is not done. One built here on
// the workspace's own repository reads not in main until its code is there and
// done once it is (a file of it changed here and in no commit holds it back
// until the plan says it done), and the lead's next step says it done on the
// plan, after the work's end too, whatever else is held; a Unit nobody took
// reads open, or, while the plan is not shared yet, waiting on that. A
// teammate's take offer never names a Unit done on its claim as being built.
// A look at the board (`team-board`) records nothing: a merge it sees that the
// record does not have yet says so, and the next step records it. Going back
// to change the Unit plan names the Units still with teams as they stand. A
// Unit nobody took that builds on one not done says it waits for that one.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { clearEngineAskMark, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { teamHandoverMarkName } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { fixtureIntentId8, REPO_ROOT, seededStateFile } from "../harness/fixtures.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript, type StandInOptions } from "../harness/scope-run.ts";
import { builtHere } from "../harness/own-repo-teams.ts";
import { asLeadsOwnCheckout } from "../harness/team-unit-merge.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  codeHost,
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
  planWordAt,
  recordHostOf,
  refundsTakenInClone,
  run,
  STATE,
  UNIT,
  takeIn,
  UTILITY,
  sharePlan,
  planFrom,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

function teamBoard(dir: string): string {
  const looked = run(ORCH, ["team-board"], dir);
  expect(looked.status, looked.out).toBe(0);
  return looked.out;
}

// The lead's project with its two code repos; with teams chosen, the lead
// builds refunds and reporting (which waits on refunds) here, and checkout-ui
// is open for any team to take.
function leadKeepsTwo(teamsFirst = true) {
  const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
  const home = makeHome({ repos: hosts });
  if (teamsFirst) teamsChosen(home.dir);
  return { hosts, home };
}

function teamsChosen(dir: string): void {
  const teams = run(STATE, ["set-unit-ownership", "team"], dir);
  expect(teams.status, teams.out).toBe(0);
  const here = run(UNIT, ["assign", "--here", "refunds,reporting"], dir);
  expect(here.status, here.out).toBe(0);
  // The plan goes to the teams by its own share; the push below is the lead's record.
  const shared = run(UNIT, ["share", "--plan"], dir);
  expect(shared.status, shared.out).toBe(0);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "teams chosen"]);
  git(dir, ["push", "-q", "origin", "main"]);
}

// The lead's chat at their project, driven by the agent stand-in until `until` picks a step.
function leadsChat(dir: string, options: StandInOptions): Directive {
  cpSync(join(REPO_ROOT, "dist", "claude"), dir, { recursive: true, force: false, errorOnExist: false });
  const host = hostFor("claude", dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["refunds", "checkout-ui", "reporting"],
    codeRepo: (unit) => [{ repo: unit === "refunds" ? "checkout-api" : "billing" }],
    ...options,
  });
  host.sessionStart("startup");
  person.say("/aidlc");
  return agent.drive(agent.next());
}

const isBoard = (d: Directive): boolean => d.kind === "print" && d.board_note !== undefined;

// A live run (Claude Code, Linux): the share question said every Unit was open
// while the thin slice was the lead's to build and the others waited on it.
describe("with a thin slice first, the plan is shared once the slice is approved", () => {
  const isShare = (d: Directive): boolean =>
    d.kind === "ask" && d.ask_type === "team-handover" && ((d.handovers ?? []) as string[]).includes("share");
  test("the lead builds the slice through its gates, then the share question comes, by pull request as AI-DLC's default says", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    // Teams chosen and nothing shared yet.
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    const end = leadsChat(home.dir, { until: isShare });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    expect(String(end.question)).toStartWith(
      "Do you want me to share the plan? I'd put it in checkout-api: the Units (refunds in checkout-api and billing, " +
        "checkout-ui in checkout-web, reporting in billing) and what each is built from",
    );
    expect(teamBoard(home.dir)).toContain("- checkout-ui, here: done");
  });
});

// The workspace is the code repository: the slice's code goes with the plan,
// so no team starts from a main without it.
describe("with a thin slice first on the workspace's own repository, the share carries the slice's code", () => {
  const isShare = (d: Directive): boolean =>
    d.kind === "ask" && d.ask_type === "team-handover" && ((d.handovers ?? []) as string[]).includes("share");
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
  test("the share question names the slice's code, the share commits it with the plan, and a team's take reads a main that has it", () => {
    const home = makeHome({ repos: {}, dependencies: UNITS, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    const end = leadsChat(home.dir, { until: isShare, codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    expect(String(end.question)).toMatch(new RegExp(
      `^Do you want me to share the plan\\? I'd put it in ${basename(home.remote)}: the Units and what each is built from` +
        `(, with your [a-z' ]+)?; everyone who can read ${basename(home.remote)} can read it\\. I'd also commit checkout-ui's code, ` +
        "the \\d+ changed files here \\(new: src/checkout-ui\\.ts, test/checkout-ui\\.test\\.ts\\), and AI-DLC's notes on the work, with the " +
        "commit message below, and push that on its own branch for a pull request\\. The other Units wait on checkout-ui until it is in main\\.\n\n",
    ));
    const choices = (end.choices ?? []) as Array<{ label: string; detail?: string }>;
    expect(choices.map((choice) => choice.label)).toEqual([
      "Share the plan, checkout-ui by pull request (Recommended)", "Share the plan and push main", "Not now",
    ]);
    expect(choices[2].detail).toBe("Nothing is pushed; say when you want it shared.");
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    const onMain = git(home.remote, ["ls-tree", "-r", "--name-only", "main"]).split("\n");
    expect(onMain).toContain("src/checkout-ui.ts");
    expect(onMain).toContain("test/checkout-ui.test.ts");
    // The plan went first, as a ref of its own in that same repository, its skeleton not yet done.
    const plan = JSON.parse(git(home.remote, ["show", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}:plan.json`]));
    expect(shared.json?.plan).toMatchObject({ commit: git(home.remote, ["rev-parse", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}`]) });
    expect(typeof plan.skeleton).toBe("string");
    expect(plan.units.find((unit: { name: string }) => unit.name === plan.skeleton)?.word).toEqual({});
  });

  test("with the slice's code already committed, the share question names only AI-DLC's record to commit", () => {
    const home = makeHome({ repos: {}, dependencies: UNITS, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    const end = leadsChat(home.dir, { until: isShare, codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    git(home.dir, ["add", "src", "test"]);
    git(home.dir, ["commit", "-q", "-m", "checkout-ui"]);
    clearEngineAskMark(home.dir, teamHandoverMarkName("share", "plan"));
    const again = next(home.dir);
    expect(String(again.question), JSON.stringify(again).slice(0, 600)).toContain("can read it. I'd also commit AI-DLC's notes on the work, with the " +
      "commit message below, and push that on its own branch for a pull request. The other Units wait on checkout-ui until it is in main.\n\n");
    expect(String(again.question)).not.toContain("null");
  });
});

// On a branch of the lead's own, the plan still goes to its repository; the
// slice's code and the record are committed on that branch, which AI-DLC does
// not push.
describe("with a thin slice first, on a branch of the lead's own, the share says both things it does", () => {
  const isShare = (d: Directive): boolean =>
    d.kind === "ask" && d.ask_type === "team-handover" && ((d.handovers ?? []) as string[]).includes("share");
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
  test("the question and its choice name the plan's push and the commit here, and the result keeps the share's own line with the address", () => {
    const home = makeHome({ repos: {}, dependencies: UNITS, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    git(home.dir, ["checkout", "-q", "-b", "my-work"]);
    const main = git(home.remote, ["rev-parse", "main"]);
    const end = leadsChat(home.dir, { until: isShare, codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    const repo = basename(home.remote);
    expect(String(end.question)).toStartWith(`This checkout is on my-work, not main. Do you want me to share the plan? I'd put it in ${repo}: `);
    expect(String(end.question)).toContain("and AI-DLC's notes on the work here on my-work, with the commit message below; I wouldn't push my-work. " +
      "The other Units wait on checkout-ui until it is in main.\n\n");
    const choices = (end.choices ?? []) as Array<{ label: string; detail?: string; command?: string }>;
    expect(choices[0].label).toBe("Share the plan, commit checkout-ui here");
    expect(choices[0].detail).toBe(`One push to ${repo} with your own git; checkout-ui's code and AI-DLC's notes on the work are committed on my-work, which is not pushed.`);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    const said = String(shared.json?.notice);
    expect(said).toStartWith(`The plan is shared in ${repo}. AI-DLC sends no notice of it, so tell whoever will take a Unit. Anyone whose workspace has no ${repo} needs this address: `);
    expect(said).toEndWith("checkout-ui's code and AI-DLC's notes on the work are committed on my-work and not pushed: push my-work and get it merged your " +
      "usual way. The other Units wait on checkout-ui until it is in main.");
    expect(git(home.remote, ["rev-parse", "main"])).toBe(main);
    expect(git(home.remote, ["for-each-ref", "refs/heads/my-work"])).toBe("");
    expect(git(home.remote, ["for-each-ref", "--format=%(refname)", "refs/aidlc/plans"])).toBe(`refs/aidlc/plans/${fixtureIntentId8(home.dir)}`);
  });

  // The slice's code committed on the lead's branch already: the commit is AI-DLC's record alone, and the
  // other Units still wait on the slice while main does not have its code.
  function committedOnMyWork(): { home: ReturnType<typeof makeHome>; repo: string } {
    const home = makeHome({ repos: {}, dependencies: UNITS, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    git(home.dir, ["checkout", "-q", "-b", "my-work"]);
    const end = leadsChat(home.dir, { until: isShare, codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    git(home.dir, ["add", "src", "test"]);
    git(home.dir, ["commit", "-q", "-m", "checkout-ui"]);
    clearEngineAskMark(home.dir, teamHandoverMarkName("plan-here", "my-work"));
    return { home, repo: basename(home.remote) };
  }
  const RECORD_ONLY = "I'd also commit AI-DLC's notes on the work here on my-work, with the commit message below; I wouldn't push my-work.";
  const COMMITTED = " AI-DLC's notes on the work are committed on my-work and not pushed: push my-work and get it merged your usual way.";
  const WAITS = " The other Units wait on checkout-ui until it is in main.";

  test("with the slice's code already committed on that branch, the question and the result name only AI-DLC's record, and the Units still wait", () => {
    const { home, repo } = committedOnMyWork();
    const again = next(home.dir);
    expect(String(again.question), JSON.stringify(again).slice(0, 600)).toContain(`everyone who can read ${repo} can read it. ${RECORD_ONLY}${WAITS}\n\n`);
    expect(String(again.question)).not.toContain("null");
    const choices = (again.choices ?? []) as Array<{ label: string; detail?: string }>;
    expect(choices[0].label).toBe("Share the plan, commit AI-DLC's notes here");
    expect(choices[0].detail).toBe(`One push to ${repo} with your own git; AI-DLC's notes on the work are committed on my-work, which is not pushed.`);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(String(shared.json?.notice)).toEndWith(`${COMMITTED}${WAITS}`);
    expect(String(shared.json?.notice)).not.toContain("checkout-ui's code");
  });

  test("with the slice's code already in main, the question and the result name only AI-DLC's record, and nothing waits", () => {
    const { home, repo } = committedOnMyWork();
    git(home.dir, ["push", "-q", "origin", "HEAD:main"]);
    const again = next(home.dir);
    expect(String(again.question), JSON.stringify(again).slice(0, 600)).toContain(`everyone who can read ${repo} can read it. ${RECORD_ONLY}\n\n`);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(String(shared.json?.notice)).toEndWith(COMMITTED);
    expect(String(shared.json?.notice)).not.toContain("wait on");
  });
});

// With no thin slice first the plan names no walking skeleton: code built here
// before the first share holds back only the Units that wait on it.
describe("Skeleton Stance off, a Unit built at the lead's project before the first share", () => {
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
  const atBuildAndTest = (d: Directive): boolean =>
    (d.kind === "run-stage" && (d as { stage?: string }).stage === "build-and-test") || /verification-command/.test(JSON.stringify(d));

  test("nothing waits on it, so neither the share question nor its line says that the other Units wait on it", () => {
    const home = makeHome({ repos: {}, dependencies: UNITS });
    expect(readFileSync(seededStateFile(home.dir), "utf-8")).toContain("- **Skeleton Stance**: off");
    leadsChat(home.dir, { until: atBuildAndTest, codeRepo: () => undefined });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    const onMain = String(next(home.dir).question ?? "").split("\n\n")[0];
    expect(onMain).toContain("I'd also commit checkout-ui's code,");
    expect(onMain).toEndWith("and push that on its own branch for a pull request.");
    expect(onMain).not.toContain("wait on checkout-ui");
    git(home.dir, ["checkout", "-q", "-b", "my-work"]);
    clearEngineAskMark(home.dir, teamHandoverMarkName("share", "plan"));
    const off = String(next(home.dir).question ?? "").split("\n\n")[0];
    expect(off).toStartWith("This checkout is on my-work, not main.");
    expect(off).toEndWith("I wouldn't push my-work.");
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    const line = String(shared.json?.notice);
    expect(line).toContain("committed on my-work and not pushed: push my-work and get it merged your usual way.");
    expect(line).not.toContain("wait on checkout-ui");
  });
});

describe("a Unit the lead's project builds reads where its Unit Progress has it", () => {
  test("built through their gates, refunds and reporting read done, and reporting never waits on refunds", () => {
    const { home } = leadKeepsTwo();
    const end = leadsChat(home.dir, { until: isBoard });
    expect(isBoard(end), JSON.stringify(end)).toBe(true);
    expect(String(end.narration)).toBe([
      "Units of fixture:",
      "- refunds, here: done",
      "- checkout-ui, open: waiting for someone to take it",
      "- reporting, here: done",
    ].join("\n"));
    expect(teamBoard(home.dir)).toContain("- reporting, here: done");
  });

  test("while refunds's gate is open, the board says it waits for the lead's approval, and reporting waits on it", () => {
    const { home } = leadKeepsTwo();
    const gate = leadsChat(home.dir, { until: (d) => d.unit_gate !== undefined && d.unit === "refunds" });
    expect(gate.unit, JSON.stringify(gate)).toBe("refunds");
    const board = teamBoard(home.dir);
    // Approved stage by stage here, so its first stage waits for the lead.
    expect(board).toContain("- refunds, here: waiting for your approval at Functional Design");
    expect(board).toContain("- reporting, here: waits on refunds");
  });

  test("a Unit built before teams were chosen, its gate still open, never reads done", () => {
    const { home } = leadKeepsTwo(false);
    // The solo walk's first Unit, built through its last stage, its checkpoint not yet asked.
    const ask = leadsChat(home.dir, { until: (d) => d.construction_checkpoint !== undefined });
    const built = String((ask.construction_checkpoint as { unit?: string }).unit);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    const board = teamBoard(home.dir);
    // Asked once for the whole Unit, as its checkpoint was, though teams approve stage by stage here.
    expect(board).toContain(`- ${built}, here: built, waiting for your approval`);
    expect(board).not.toContain(`- ${built}, here: done`);
  });

  test("teams chosen after a Unit started here: the Units not started are left for the teams, and the one started stays here", () => {
    const { home } = leadKeepsTwo(false);
    const ask = leadsChat(home.dir, { until: (d) => d.construction_checkpoint !== undefined });
    const built = String((ask.construction_checkpoint as { unit?: string }).unit);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    const board = teamBoard(home.dir);
    expect(board).toContain(`- ${built}, here: built, waiting for your approval`);
    for (const unit of ["refunds", "checkout-ui", "reporting"].filter((name) => name !== built)) {
      // The plan is not shared yet, so nobody can take them.
      expect(board, board).toContain(`- ${unit}, waiting: the plan is not shared yet`);
    }
    // The lead's next step builds none of them here.
    const step = next(home.dir);
    expect(step.kind === "run-stage" && step.unit !== built, JSON.stringify(step).slice(0, 600)).toBe(false);
  });
});

// A live run (Claude Code, Linux): after the share the lead's board and status
// called a Unit that builds on another, not built yet, open for anyone to take,
// while the teammate's offer said it waits.
describe("a Unit nobody has taken that builds on one not done", () => {
  const WAITS = "- reporting: waiting for refunds";
  test("says what it waits for on the board, in status and at the step, while that Unit is open or taken", () => {
    const home = makeHome({ repos: {} });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    const status = (): string => {
      const looked = run(UTILITY, ["status"], home.dir);
      expect(looked.status, looked.out).toBe(0);
      return looked.out;
    };
    for (const text of [teamBoard(home.dir), status(), String(next(home.dir).narration)]) {
      expect(text).toContain(WAITS);
      expect(text).toContain("- refunds, open: waiting for someone to take it");
    }
    // The teammate's own offer says the same.
    const chat = { ...ENV, AIDLC_SESSION_OVERRIDE: "bea-chat" };
    const bea = cloneOf(home.remote, "bea");
    expect(String(next(bea, chat).question)).toContain("reporting is waiting for refunds.");
    expect(takeIn("payments", ["refunds", "--plan", fixtureIntentId8(home.dir), "--from", home.remote], bea, chat).status).toBe(0);
    const board = teamBoard(home.dir);
    expect(board).toMatch(/- refunds, payments space: building since [^\n]*, taken by bea\n/);
    expect(board).toContain(WAITS);
  });
});

describe("a teammate's take offer", () => {
  test("a fresh clone never names a Unit done on its claim as being built, and what waited on it is ready", () => {
    // Nobody took reporting, so it is open for a team to take once refunds is done.
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    // The lead's state as last pushed, before this record of the merge.
    const bob = cloneOf(home.remote, "bob");
    const offer = next(bob);
    expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
    expect(String(offer.question)).not.toContain("is building refunds");
    expect(String(offer.question)).toContain("You can start checkout-ui (its code probably goes in checkout-web), or reporting (its code probably goes in billing).");
  });
});

describe("a look at the board records nothing, and says so", () => {
  test("a merge team-board sees is not recorded yet, the next step records it, and the board then reads done", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    expect(teamBoard(home.dir)).toContain(
      "- refunds, payments space: built by alice, checkout-api merged, billing merged (2 of 2 merged), not recorded yet: " +
        "the next step here records it and opens reporting",
    );
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "UNIT_MERGED")).toEqual([]);
    expect(planWordAt(home, "refunds")).not.toMatchObject({ done: true });
    next(home.dir);
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "UNIT_MERGED")).toHaveLength(1);
    const after = teamBoard(home.dir);
    expect(after).toContain("- refunds, payments space: built by alice, done");
    expect(after).not.toContain("not recorded yet");
  });

  test("with no look at the board, a team's merge is recorded at the lead's next message while the lead's project builds its own Unit", () => {
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-chat" };
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    expect(run(UNIT, ["assign", "--here", "checkout-ui"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    // The lead's chat looks at the claims while it builds checkout-ui; alice then takes refunds.
    const building = next(home.dir, chat);
    expect(building.unit, JSON.stringify(building).slice(0, 400)).toBe("checkout-ui");
    const alice = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) cloneCode(host, alice, name, "alice");
    expect(takeIn("payments", ["refunds", ...planFrom(plan)], alice).status).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "carry on" }, home.dir);
    next(home.dir, chat);
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "UNIT_MERGED")).toHaveLength(1);
    expect(planWordAt(plan, "refunds")).toMatchObject({ done: true });
  });
});

describe("going back to change the Unit plan while teams build Units", () => {
  test("names each Unit taken as it stands with whoever took it, never an open one, main's claim, land and publish words", () => {
    const { home } = refundsTakenInClone();
    git(home.dir, ["fetch", "-q", "origin"]);
    const step = next(home.dir, undefined, ["--stage", "units-generation"]);
    const notices = (step.change_notices ?? []) as string[];
    expect(notices, JSON.stringify(step)).toContain(
      "Still taken: refunds (being built by alice in payments). A Unit someone has started keeps the plan it took.",
    );
    // checkout-ui and reporting, which nobody took, are not with a team.
    expect(notices.find((notice) => notice.startsWith("Still taken:"))).not.toMatch(/checkout-ui|reporting/);
    expect(JSON.stringify(step)).not.toContain("Still claimed");
    expect(JSON.stringify(step)).not.toContain("publishes again");
  });

  test("a Unit taken after the lead's chat last looked reads as taken: the line looks at the claims as they are when it is said", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    // The lead's chat looks at the teams' claims once; alice takes refunds after that.
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-chat" };
    next(home.dir, chat);
    const alice = cloneOf(home.remote, "alice");
    const took = takeIn("payments", ["refunds", ...planFrom(plan)], alice);
    expect(took.status, took.out).toBe(0);
    const step = next(home.dir, chat, ["--stage", "units-generation"]);
    const line = ((step.change_notices ?? []) as string[]).find((notice) => notice.startsWith("Still taken:"));
    expect(line, JSON.stringify(step)).toContain("refunds (being built by alice in payments)");
  });

  test("a Unit whose team pushed it reads pushed and not merged yet, never as being built", () => {
    const { home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const step = next(home.dir, undefined, ["--stage", "units-generation"]);
    const line = ((step.change_notices ?? []) as string[]).find((notice) => notice.startsWith("Still taken:"));
    expect(line, JSON.stringify(step)).toContain("refunds (pushed by alice in payments, not merged yet)");
    expect(line).not.toContain("being built");
  });
});

// A live run (the lead of work teams build, every Unit left open): recording
// a team's merge was tied to carrying on, which would have carried on the
// Units the lead left open. Nothing is built at the lead's project until the
// lead says so.
describe("the lead's project builds nothing it was not asked to", () => {
  function refundsMerged() {
    const taken = refundsTakenInClone();
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    mergeOnHost(taken.hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(taken.hosts.billing, "refunds", "squash");
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    return taken;
  }
  const merged = (dir: string) => readAuditShardEvents(dir).filter((row) => row.event === "UNIT_MERGED").length;

  test("with every other Unit open, the lead's next records a team's merge and is the board, with nothing started", () => {
    const { home } = refundsMerged();
    const step = next(home.dir);
    expect(step.kind, JSON.stringify(step).slice(0, 400)).toBe("print");
    expect(String(step.narration)).toContain("- refunds, payments space: built by alice, done");
    expect(merged(home.dir)).toBe(1);
    expect(readAuditShardEvents(home.dir).some((row) => row.event === "UNIT_STARTED")).toBe(false);
  });

  // A live run: every look said the lead's project was on Functional Design
  // for the first Unit, while it built nothing.
  test("a look at where things stand names no stage as now while the lead's project waits on the Units", () => {
    const { home, alice } = refundsTakenInClone();
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(next(home.dir).kind).toBe("print");
    const status = run(UTILITY, ["status"], home.dir).out;
    expect(status).toContain("Current Stage:  none here: the Units left are taken or open to take (below)\n");
    expect(status).toContain("Status:         Waiting on the Units below\n");
    expect(status).not.toContain("Active Agent:");
    expect(status).not.toContain("Current Step:");
    expect(status).not.toContain("Next Stage:");
    expect(status).not.toMatch(/CONSTRUCTION .*Unit \d+ of \d+/);
    expect(status).toMatch(/- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice/);
    // The plan's own count, the Units' own stages in it, as solo work counts them.
    expect(status).toMatch(/^Completion: {5}\d+\/\d+ stages \(\d+%\)$/m);
    // A taker's own build counts its stages as always.
    expect(run(UTILITY, ["status"], alice).out).toMatch(/^Completion: {5}\d+\/\d+ stages \(\d+%\)$/m);
    // Once the lead asks for a Unit here, its stage is said again.
    expect(run(UNIT, ["assign", "--here", "checkout-ui"], home.dir).status).toBe(0);
    expect(next(home.dir).unit).toBe("checkout-ui");
    expect(run(UTILITY, ["status"], home.dir).out).toContain("Current Stage:  Functional Design");
  });

  // A live run (the lead in a workspace of their own): status, the only step
  // of the look, named Functional Design with the Architect on it and a next
  // stage, because no board had run on the state since it last changed.
  test("before any board on this state, a look at where things stand still says the lead's project waits on the Units", () => {
    const { home } = refundsTakenInClone();
    git(home.dir, ["fetch", "-q", "origin"]);
    const waits = (): void => {
      const status = run(UTILITY, ["status"], home.dir).out;
      expect(status).toContain("Current Stage:  none here: the Units left are taken or open to take (below)\n");
      expect(status).toContain("Status:         Waiting on the Units below\n");
      expect(status).not.toContain("Active Agent:");
      expect(status).not.toContain("Next Stage:");
    };
    waits();
    // A board, then the state changes under it: the look still says it waits.
    expect(next(home.dir).kind).toBe("print");
    expect(run(STATE, ["set-unit-gate-rhythm", "unit-end"], home.dir).status).toBe(0);
    waits();
  });

  // A live run: the board's bare space names read as teams the lead never named.
  test("a take's row names its space as a space, and a take in a default space has no column", () => {
    const { home } = refundsTakenInClone();
    const bea = cloneOf(home.remote, "bea");
    expect(run(UNIT, ["take", "checkout-ui", ...planFrom(home)], bea).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const board = String(next(home.dir).narration);
    expect(board).toMatch(/- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice/);
    expect(board).toMatch(/- checkout-ui: building since \d{1,2} [A-Z][a-z]{2}, taken by bea/);
  });

  // A take gone quiet is plain to see: a take's row says the day it was taken,
  // the author date of the take's own commit on its record.
  test("a take not pushed yet: its row says the day it was taken, and a proposal after it does not move the day", () => {
    const { home, alice, record } = refundsTakenInClone();
    writeFileSync(join(record, "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const later = "2030-01-05T10:00:00+00:00";
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], alice,
      { ...ENV, GIT_AUTHOR_DATE: later, GIT_COMMITTER_DATE: later });
    expect(sent.status, sent.out).toBe(0);
    const [taken, proposed] = git(recordHostOf(home, "refunds"), ["log", "--reverse", "--format=%aI", `refs/aidlc/claims/${home.id8}/refunds`]).split("\n");
    // git writes UTC as "+00:00" or "Z" by platform: the time is what is compared.
    expect(Date.parse(proposed)).toBe(Date.parse(later));
    const at = /^\d{4}-(\d{2})-(\d{2})T/.exec(taken)!;
    const day = `${Number(at[2])} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(at[1]) - 1]}`;
    git(home.dir, ["fetch", "-q", "origin"]);
    // The lead's board (the step itself asks about the proposal first).
    const board = teamBoard(home.dir);
    expect(board, board).toContain(`- refunds, payments space: building since ${day}, taken by alice`);
    expect(board).not.toContain("5 Jan");
  });

  // Main's own team flow (one repository, claim branches) keeps its own board as it was.
  test("main's own team flow: its board for a claimed Unit is as it was, with no day", () => {
    const home = makeHome({ repos: {}, state: homeState(["- **Unit Ownership**: team"]) });
    const bob = cloneOf(home.remote, "bob");
    const claimed = run(UNIT, ["claim", "refunds", "--team", "payments"], bob);
    expect(claimed.status, claimed.out).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const board = teamBoard(home.dir);
    expect(board).toContain("**Claimed:** refunds (payments). **Claimable:** checkout-ui. **Waiting:** reporting waits on refunds.");
    expect(board).not.toContain(" since ");
  });

  test("the lead's plain words to record a team's merge reach the step that records it, and nothing is started", () => {
    const { home } = refundsMerged();
    const words = next(home.dir, ENV, ["The refunds Unit is merged. I want that recorded now, nothing else."]);
    expect(String(words.message), JSON.stringify(words).slice(0, 400)).toMatch(/run `[^`]*orchestrate\.ts next` with nothing after it/);
    const step = next(home.dir);
    expect(step.kind, JSON.stringify(step).slice(0, 400)).toBe("print");
    expect(merged(home.dir)).toBe(1);
    expect(readAuditShardEvents(home.dir).some((row) => row.event === "UNIT_STARTED")).toBe(false);
  });
});

// A live run: a team's change waited for the lead's answer while the lead's
// look said nothing was blocked on them; it was put to them only at a later
// step.
describe("a team's change waiting for the lead's answer", () => {
  const REQUIREMENTS = "inception/requirements-analysis/requirements.md";
  const ROW = /^- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice; the change alice proposed to the requirements waits for your answer$/m;
  function proposed() {
    const taken = refundsTakenInClone();
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    return taken;
  }

  test("is on its Unit's row in status, team-board and the step's board, one text, and goes once it is answered", () => {
    const { home } = proposed();
    expect(teamBoard(home.dir)).toMatch(ROW);
    expect(run(UTILITY, ["status"], home.dir).out).toMatch(ROW);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, home.dir);
    const step = next(home.dir);
    expect(String(step.narration), JSON.stringify(step).slice(0, 600)).toMatch(ROW);
    expect(teamBoard(home.dir).trim()).toBe(String(step.narration));
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    expect(teamBoard(home.dir)).toMatch(/^- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice$/m);
  });

  test("in a checkout that did not make the plan, its row says nothing of it", () => {
    const { home } = proposed();
    // The plan's rows in the lead's own shard, as after the lead's Inception, so a clone did not make it.
    asLeadsOwnCheckout(home.dir);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "plan approved"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const bob = cloneOf(home.remote, "bob");
    const board = teamBoard(bob);
    expect(board).toMatch(/^- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice$/m);
    expect(board).not.toContain("waits for your answer");
  });
});

// Work on the workspace's own repository: a Unit the lead builds here after
// sharing the plan is done in the plan only once its code is in main, so the
// Units that wait on it are not offered before then.
describe("a Unit the lead builds here after the share, on the workspace's own repository", () => {
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
  const OFFER = "refunds is built on your computer but is not in main yet, so nobody can start reporting.";
  // `before` runs once the plan is shared, before the Unit is assigned here; `dependencies` replaces UNITS.
  function builtHereAfterShare(
    here = "refunds",
    options: { dependencies?: string; before?: (home: ReturnType<typeof makeHome>) => void } = {},
  ): { home: ReturnType<typeof makeHome>; last: Directive } {
    const home = makeHome({ repos: {}, dependencies: options.dependencies ?? UNITS });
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
    const agent = new AgentStandIn(host, person, {
      units: ["refunds", "checkout-ui", "reporting"],
      codeRepo: () => undefined,
      until: (d: Directive) => {
        last = d;
        return (d.kind === "print" && d.board_note !== undefined) ||
          (d.kind === "ask" && (String(d.question).startsWith(OFFER) || / built on your computer but /.test(String(d.question)) ||
            / does not have .* yet\. Bring it up to date /.test(String(d.question))));
      },
    });
    host.sessionStart("startup");
    person.say("/aidlc");
    agent.drive(agent.next());
    return { home, last: last! };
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

  test("with two Units the lead keeps here and nothing waiting on either, the question comes once, after the second", () => {
    const { home, last } = builtHereAfterShare("refunds,checkout-ui", { dependencies: TWO });
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("ask");
    expect(String(last.question)).toStartWith("refunds and checkout-ui are built on your computer but are not in main yet. Do you want me to commit their ");
    expect(labels(last)).toEqual(["Not now", "Push refunds and checkout-ui straight to main", "Push refunds and checkout-ui to their own branch for a pull request"]);
    const board = run(ORCH, ["team-board"], home.dir).out;
    expect(board).toContain("- refunds, here: built, but not in main yet");
    expect(board).toContain("- checkout-ui, here: built, but not in main yet");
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
    expect(String(next(home.dir).question)).toBe("refunds's code is in main now. Want me to switch you back to main?");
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
    const back = next(home.dir);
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
  // `tracked`: refunds's two files are in main before it is built, so its build edits files git tracks, and the
  // edit is left on disk, staged, or committed here and not pushed.
  function builtHereAlone(to: "build-and-test" | "end", tracked?: "edited" | "staged" | "committed"):
    { home: ReturnType<typeof makeHome>; agent: AgentStandIn; last: Directive; goOn: () => void } {
    const state = homeState()
      .replace(/^- \[ \] (nfr-requirements|nfr-design|infrastructure-design) (\S+) EXECUTE$/gm, "- [ ] $1 $2 SKIP")
      .replace(/^(- \[ \] build-and-test .*)$/m, `$1\n- [ ] ci-pipeline ${D} SKIP\n\n### OPERATION PHASE\n${OPERATION.map((stage) => `- [ ] ${stage} ${D} SKIP`).join("\n")}`);
    const home = makeHome({ repos: {}, dependencies: ALONE, state });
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

  test("pushed before Build and Test with nothing held elsewhere: the plan closes with it done", () => {
    const { home, agent, last, goOn } = builtHereAlone("build-and-test");
    pushMain(home);
    goOn();
    const end = agent.drive(last);
    expect(end.kind, JSON.stringify(end).slice(0, 600)).toBe("done");
    expect(planClosed(home)).toBeDefined();
    expect(planWord(home)?.done).toBe(true);
    expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
  });

  test("pushed after the work finished and the plan closed: the lead's next step says it done on the plan, the plan stays closed, and the step's words are as before", () => {
    const { home, last } = builtHereAlone("end");
    expect(last.kind, JSON.stringify(last).slice(0, 600)).toBe("done");
    const closed = planClosed(home);
    expect(closed).toBeDefined();
    expect(planWord(home)?.done).toBeUndefined();
    const before = next(home.dir);
    pushMain(home);
    const after = next(home.dir);
    expect(planWord(home)?.done).toBe(true);
    expect(planClosed(home)).toEqual(closed);
    expect(after.narration).toBe(before.narration);
    expect(noticesOf(after as Directive)).toEqual(noticesOf(before as Directive));
    expect(teamBoard(home.dir)).toContain("- refunds, here: done\n");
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

// Until the lead shares the plan nobody can take a Unit: the board says so on
// each row a team could otherwise take, wherever the lead reads it, and once
// the plan is shared the row is open again, or says the Unit it waits for.
describe("while the plan is not shared yet, each Unit nobody has taken says so", () => {
  const WAITS = "waiting: the plan is not shared yet";
  const OPEN = "open: waiting for someone to take it";
  // Status's Current Stage line while the lead's project builds nothing.
  const STAGE_WAITS = "Current Stage:  none here: the plan is not shared yet, so nobody can take the Units left (below)\n";
  const STAGE_OPEN = "Current Stage:  none here: the Units left are taken or open to take (below)\n";
  const rows = (...lines: string[]): string => ["Units of fixture:", ...lines].join("\n");
  const every = (state: string): string => rows(...["refunds", "checkout-ui", "reporting"].map((unit) => `- ${unit}, ${state}`));
  // Once shared: reporting builds on refunds, which nobody has finished.
  const SHARED = rows(`- refunds, ${OPEN}`, `- checkout-ui, ${OPEN}`, "- reporting: waiting for refunds");
  const codeRepos = () => ({ "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") });
  // Teams chosen, committed and pushed, the plan not shared.
  function teamsPushed(home: ReturnType<typeof makeHome>, before?: (dir: string) => void): ReturnType<typeof makeHome> {
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    before?.(home.dir);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    return home;
  }
  const chatOf = (name: string): NodeJS.ProcessEnv => ({ ...ENV, AIDLC_SESSION_OVERRIDE: name });

  test("after Not now to sharing the plan: every look, a new chat, the board look and status; shared, or moved, each Unit is open or waits for the one it builds on", () => {
    const layouts: Record<string, () => ReturnType<typeof makeHome>> = {
      "the plan in a code repository": () => makeHome({ repos: codeRepos() }),
      "the plan in the workspace's own repository": () => makeHome({ repos: {} }),
    };
    for (const [where, make] of Object.entries(layouts)) {
      const home = teamsPushed(make());
      const chat = chatOf(`not-shared-${where.length}`);
      expect(String(next(home.dir, chat).question), where).toStartWith("Do you want me to share the plan?");
      // Not now (its command is the next step): the board.
      const board = next(home.dir, chat);
      expect(board.kind, `${where}: ${JSON.stringify(board).slice(0, 600)}`).toBe("print");
      expect(String(board.narration), where).toBe(every(WAITS));
      expect(String(next(home.dir, chat).narration), where).toBe(every(WAITS));
      expect(String(next(home.dir, chatOf(`not-shared-new-${where.length}`)).narration), where).toBe(every(WAITS));
      expect(teamBoard(home.dir), where).toContain(every(WAITS));
      const status = run(UTILITY, ["status"], home.dir);
      expect(status.status, status.out).toBe(0);
      expect(status.out, where).toContain(every(WAITS));
      expect(status.out, where).toContain(STAGE_WAITS);
      const shared = run(UNIT, ["share", "--plan"], home.dir, chat);
      expect(shared.status, shared.out).toBe(0);
      expect(String(next(home.dir, chat).narration), where).toBe(SHARED);
      expect(teamBoard(home.dir), where).toContain(SHARED);
      expect(run(UTILITY, ["status"], home.dir).out, where).toContain(STAGE_OPEN);
      if (where === "the plan in a code repository") {
        expect(run(UNIT, ["share", "--plan", "--repo", "billing"], home.dir, chat).status).toBe(0);
        expect(teamBoard(home.dir), where).toContain(SHARED);
      }
    }
  });

  test("a Unit built here, and a thin slice built first, keep their own rows while the others wait for the plan", () => {
    const here = teamsPushed(makeHome({ repos: codeRepos() }), (dir) => expect(run(UNIT, ["assign", "--here", "refunds"], dir).status).toBe(0));
    const chat = chatOf("built-here");
    expect(String(next(here.dir, chat).question)).toStartWith("Do you want me to share the plan?");
    // Not now: the lead's own Unit is built here.
    expect(next(here.dir, chat).unit).toBe("refunds");
    expect(teamBoard(here.dir)).toContain(rows("- refunds, here: not started yet", `- checkout-ui, ${WAITS}`, `- reporting, ${WAITS}`));
    const slice = teamsPushed(makeHome({ repos: codeRepos(), state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") }));
    expect(next(slice.dir, chatOf("slice")).unit).toBe("checkout-ui");
    expect(teamBoard(slice.dir)).toContain(rows(`- refunds, ${WAITS}`, "- checkout-ui, here: not started yet", `- reporting, ${WAITS}`));
  });

  test("the plan's repository has no address here, or its host refuses the share: the board says the plan is not shared yet", () => {
    const unaddressed = teamsPushed(makeHome({ repos: { "checkout-api": "", billing: codeHost("billing") } }));
    const chat = chatOf("no-address");
    expect(String(next(unaddressed.dir, chat).narration)).toStartWith("checkout-api has no remote here, so there is nowhere to put the plan yet.");
    expect(String(next(unaddressed.dir, chat).narration)).toBe(every(WAITS));
    const hosts = codeRepos();
    // The plan's repository takes no ref of AI-DLC's.
    const refuse = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\nwhile read old new ref; do\n  case \"$ref\" in refs/aidlc/*) echo 'error: refs/aidlc is not allowed here' >&2; exit 1;; esac\ndone\nexit 0\n");
    chmodSync(refuse, 0o755);
    const refused = teamsPushed(makeHome({ repos: hosts }));
    const lead = chatOf("plan-refused");
    expect(String(next(refused.dir, lead).question)).toStartWith("Do you want me to share the plan?");
    run(UNIT, ["share", "--plan"], refused.dir, lead);
    expect(git(hosts["checkout-api"], ["for-each-ref", "--format=%(refname)", "refs/aidlc/"])).toBe("");
    expect(teamBoard(refused.dir)).toContain(every(WAITS));
  });
});
