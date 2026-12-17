// covers: subcommand:aidlc-unit:share, subcommand:aidlc-unit:take, subcommand:aidlc-orchestrate:team-board, function:planFilesNow, function:checkTeamResults, function:teamHomeClaims, function:unitBoardRows
//
// A Unit the lead's project builds is done on the shared plan when it is done,
// so a teammate's take is not refused once the lead has shared. With a thin
// slice first across code repos, the share itself says the slice done once it
// is through its gates, and a teammate takes a Unit that waits only on it with
// no further step at the lead's project. A Unit the lead builds here after the
// share is done on the plan at the step after its last approval. A look (the
// board, the status, a run of one stage) writes nothing, and while the plan
// still holds such a Unit the board says so as it does for a team's merge, never
// that a Unit waiting on it is open; while the plan's repository does not
// answer, each step after a message looks again and says it could not be
// reached, never calling it a merge, and the next step once it answers writes
// it. With the workspace itself listed among the work's repos, the slice
// is done on its approval alone, as across repos. On the workspace's own
// repository the share says the slice done only once its code is in main, and a
// Unit built there alone before teams were chosen too.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { fixtureIntentId8, REPO_ROOT } from "../harness/fixtures.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript, type StandInOptions } from "../harness/scope-run.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneOf,
  codeHost,
  ENV,
  git,
  GIT_ENV,
  type Home,
  homeState,
  makeHome,
  ORCH,
  planRefOf,
  run,
  sharePlan,
  STATE,
  takeIn,
  teamWorkspace,
  tempDir,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// The work's Unit plan across two code repos: orders first (the thin slice, when
// the scope builds one), and refunds and reporting each waiting only on it.
const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
  "  - name: orders\n    kind: service\n    repos: [checkout-api, billing]\n    depends_on: []\n" +
  "  - name: refunds\n    kind: service\n    repos: [checkout-api]\n    depends_on: [orders]\n" +
  "  - name: reporting\n    kind: service\n    repos: [billing]\n    depends_on: [orders]\n```\n";
const SLICE_ON = homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on");
const codeRepo = (unit: string): Array<{ repo: string; folder?: string }> =>
  unit === "orders" ? [{ repo: "checkout-api" }, { repo: "billing" }] : [{ repo: unit === "refunds" ? "checkout-api" : "billing" }];

const isShare = (d: Directive): boolean =>
  d.kind === "ask" && d.ask_type === "team-handover" && ((d.handovers ?? []) as string[]).includes("share");
const isBoard = (d: Directive): boolean => d.kind === "print" && d.board_note !== undefined;

// The lead's chat at their project, driven by the agent stand-in until `until` picks a step.
function leadsChat(home: Home, options: StandInOptions): { agent: AgentStandIn; person: PersonScript; end: Directive } {
  cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
  const host = hostFor("claude", home.dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, { units: ["orders", "refunds", "reporting"], codeRepo, ...options });
  host.sessionStart("startup");
  person.say("/aidlc");
  return { agent, person, end: agent.drive(agent.next()) };
}

function teamsChosen(home: Home): void {
  const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
  expect(teams.status, teams.out).toBe(0);
}

// The shared plan's word for each Unit, read at the plan's own host.
function planWords(planHost: string, id8: string): Record<string, Record<string, unknown>> {
  const plan = JSON.parse(git(planHost, ["show", `${planRefOf(id8)}:plan.json`])) as { units: Array<{ name: string; word: Record<string, unknown> }> };
  return Object.fromEntries(plan.units.map((unit) => [unit.name, unit.word]));
}

function teamBoard(dir: string): string {
  const looked = run(ORCH, ["team-board"], dir);
  expect(looked.status, looked.out).toBe(0);
  return looked.out;
}

describe("with a thin slice first across code repos, the share says the slice done once it is through its gates", () => {
  test("a teammate takes a Unit that waits only on the slice right after the share, with no further step at the lead's project", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, dependencies: UNITS, state: SLICE_ON });
    teamsChosen(home);
    const { end } = leadsChat(home, { until: isShare });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    const plan = sharePlan(home);
    const planHost = Object.values(plan.hosts)[0];
    expect(planWords(planHost, plan.id8).orders).toMatchObject({ done: true });
    const bea = teamWorkspace(hosts, "bea");
    const took = takeIn("payments", ["refunds", "--plan", plan.id8, "--from", planHost], bea);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toStartWith("refunds is yours.");
    const board = teamBoard(home.dir);
    expect(board).toContain("- orders, here: done\n");
    expect(board).toMatch(/- refunds, payments space: building[^\n]*taken by bea/);
    expect(board).toContain("- reporting, open: waiting for someone to take it");
    // The lead's word that it merged keeps working as it does, and the plan keeps it done.
    const said = run(UNIT, ["merged", "orders", "--repo", "checkout-api", "--person-words", "orders is merged"], home.dir);
    expect(said.status, said.out).toBe(0);
    expect(planWords(planHost, plan.id8).orders).toMatchObject({ done: true });
  });
});

// The thin slice off: orders is a Unit the lead keeps here (assign --here) and builds after the share.
describe("a Unit the lead builds here after the share is done on the plan at the step after its last approval", () => {
  function keptHereAndShared(options: StandInOptions = {}) {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, dependencies: UNITS });
    teamsChosen(home);
    const here = run(UNIT, ["assign", "--here", "orders"], home.dir);
    expect(here.status, here.out).toBe(0);
    const plan = sharePlan(home);
    const planHost = Object.values(plan.hosts)[0];
    expect(planWords(planHost, plan.id8).orders).not.toMatchObject({ done: true });
    return { hosts, home, plan, planHost, ...leadsChat(home, { until: isBoard, ...options }) };
  }

  test("the step after the approval writes it done, and a teammate takes a Unit waiting on it", () => {
    const { hosts, plan, planHost, end } = keptHereAndShared();
    expect(isBoard(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    expect(planWords(planHost, plan.id8).orders).toMatchObject({ done: true });
    const took = takeIn("payments", ["reporting", "--plan", plan.id8, "--from", planHost], teamWorkspace(hosts, "bea"));
    expect(took.status, took.out).toBe(0);
  });
});

// The thin slice shared before it is built, with receipts beside it in the first
// batch (no edge to it) and refunds and reporting waiting on it: the plan holds
// all three behind the slice until it says the slice done.
const WITH_RECEIPTS = UNITS.replace("  - name: refunds\n", "  - name: receipts\n    kind: service\n    repos: [billing]\n    depends_on: []\n  - name: refunds\n");

describe("while the plan's repository does not take the write of a slice finished after the share", () => {
  test("each step after a message says the plan's repository could not be reached, without a merge in it; the board says what holds the Units; looks write nothing; the next step writes it", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, dependencies: WITH_RECEIPTS, state: SLICE_ON });
    teamsChosen(home);
    const plan = sharePlan(home);
    const planHost = Object.values(plan.hosts)[0];
    expect(planWords(planHost, plan.id8).orders).not.toMatchObject({ done: true });
    // The person approves the slice's last stage, the last of its gates; then its repository is moved aside into a
    // folder of this case for the steps after it, so the plan's repository does not answer there.
    const lastStage = (JSON.parse(git(planHost, ["show", `${planRefOf(plan.id8)}:plan.json`])) as { unit_stages: string[] }).unit_stages.at(-1);
    let stopAt = (d: Directive): boolean => d.unit === "orders" && d.stage === lastStage && Boolean(d.unit_gate);
    const { agent, person, end: lastGate } = leadsChat(home, {
      units: ["orders", "receipts", "refunds", "reporting"], until: (d) => stopAt(d), lookAgain: false,
    });
    expect(Boolean(lastGate.unit_gate), JSON.stringify(lastGate).slice(0, 600)).toBe(true);
    agent.unitGate(lastGate);
    const away = join(tempDir("plan-away"), "host");
    renameSync(planHost, away);
    const from = agent.directives.length;
    stopAt = isBoard;
    const end = agent.drive(agent.next());
    expect(isBoard(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    // Each message in a later second than the look before it, so it earns its look again.
    const step = (...args: string[]): Directive => {
      Bun.sleepSync(1100);
      person.say(args.length === 0 ? "/aidlc" : `/aidlc ${args.join(" ")}`);
      return agent.next(...args);
    };
    const unreached = "checkout-api could not be reached just now, so the board may be behind: it shows what I last read from it.";
    const steps = [step(), step()];
    const said = agent.directives.slice(from).flatMap((d) => (d.change_notices ?? []) as string[]);
    expect(steps.map((d) => ((d.change_notices ?? []) as string[]).includes(unreached)), said.join("\n")).toEqual([true, true]);
    expect(said.filter((line) => line.includes("on the plan in checkout-api")), said.join("\n")).toEqual([]);
    expect(said.join("\n")).not.toContain("merge of orders");
    renameSync(away, planHost);
    const tip = git(planHost, ["rev-parse", planRefOf(plan.id8)]);
    const board = teamBoard(home.dir);
    expect(board).toContain("- orders, here: done, not recorded yet: the next step here records it and opens receipts, refunds and reporting\n");
    for (const unit of ["receipts", "refunds", "reporting"]) expect(board).toContain(`- ${unit}: waiting for orders`);
    expect(board).not.toContain("open: waiting for someone to take it");
    const status = run(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts"), ["engine", "status"], home.dir);
    expect(status.status, status.out).toBe(0);
    step("--stage", "reverse-engineering", "--single");
    expect(git(planHost, ["rev-parse", planRefOf(plan.id8)])).toBe(tip);
    expect(planWords(planHost, plan.id8).orders).not.toMatchObject({ done: true });
    step();
    expect(planWords(planHost, plan.id8).orders).toMatchObject({ done: true });
    expect(teamBoard(home.dir)).toContain("- receipts, open: waiting for someone to take it");
    const took = takeIn("payments", ["receipts", "--plan", plan.id8, "--from", planHost], teamWorkspace(hosts, "bea"));
    expect(took.status, took.out).toBe(0);
  });
});

// The workspace is the code repository: the slice's code goes with the plan, so
// the share says it done only once that code is in main, also where the slice
// changes files already there and its change is not committed yet.
describe("on the workspace's own repository, the share says the slice done only once its code is in main", () => {
  test("a slice that changes files already in main, not committed yet, is not done on the plan at the share", () => {
    const OWN_UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
      "  - name: refunds\n    kind: service\n    depends_on: []\n" +
      "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
      "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
    const home = makeHome({ repos: {}, dependencies: OWN_UNITS, state: SLICE_ON });
    // The files the slice's build writes are in main already, as an earlier version.
    mkdirSync(join(home.dir, "src"), { recursive: true });
    mkdirSync(join(home.dir, "test"), { recursive: true });
    writeFileSync(join(home.dir, "src", "checkout-ui.ts"), "export const checkoutUi = \"first\";\n");
    writeFileSync(join(home.dir, "test", "checkout-ui.test.ts"), "// first\n");
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "checkout-ui, first version"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    teamsChosen(home);
    const { end } = leadsChat(home, { until: isShare, units: ["refunds", "checkout-ui", "reporting"], codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    expect(git(home.dir, ["diff", "--name-only", "--", "src/checkout-ui.ts"])).toBe("src/checkout-ui.ts");
    const byPullRequest = ((end.choices ?? []) as Array<{ label: string; command?: string }>).find((choice) => choice.label.includes("pull request"));
    expect(byPullRequest?.command, JSON.stringify(end.choices)).toBeDefined();
    const shared = spawnSync("bash", ["-c", bashLine(byPullRequest!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(shared.status, `${shared.stdout}${shared.stderr}`).toBe(0);
    const plan = JSON.parse(git(home.remote, ["show", `${planRefOf(fixtureIntentId8(home.dir))}:plan.json`])) as {
      skeleton: string; units: Array<{ name: string; word: Record<string, unknown> }>;
    };
    expect(plan.skeleton).toBe("checkout-ui");
    expect(plan.units.find((unit) => unit.name === "checkout-ui")?.word).toEqual({});
  });
});

// With no thin slice, a Unit the lead built alone before choosing teams goes
// with the plan's share on the workspace's own repository too: the share
// question says the Unit waiting on it can be taken once its code is in main,
// and the plan says the same.
describe("on the workspace's own repository with no thin slice, a Unit built before teams is done on the plan only once its code is in main", () => {
  test("shared by pull request right after its approval, its word stays open and the Unit waiting on it is not taken yet", () => {
    // The walk takes each level of the plan in name order, so refunds is built first.
    const OWN_UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
      "  - name: refunds\n    kind: service\n    depends_on: []\n" +
      "  - name: web-ui\n    kind: ui\n    depends_on: []\n" +
      "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";
    const home = makeHome({ repos: {}, dependencies: OWN_UNITS });
    const units = ["refunds", "web-ui", "reporting"];
    // The work's start, as every run records it, so its walk can ask and answer the check command at the first checkpoint.
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, home.dir);
    // The lead's walk alone builds refunds through its checkpoint and stops as the next Unit starts.
    const alone = leadsChat(home, { until: (d) => d.kind === "run-stage" && typeof d.unit === "string" && d.unit !== "refunds", units, codeRepo: () => undefined }).end;
    expect(alone.kind === "run-stage" && alone.unit === "web-ui", JSON.stringify(alone).slice(0, 600)).toBe(true);
    // Then the lead chooses several teams, and their next chat asks to share the plan.
    teamsChosen(home);
    const { end } = leadsChat(home, { until: isShare, units, codeRepo: () => undefined });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    expect(String(end.question)).toContain("reporting can be taken once refunds is in main.");
    const byPullRequest = ((end.choices ?? []) as Array<{ label: string; command?: string }>).find((choice) => choice.label.includes("pull request"));
    expect(byPullRequest?.command, JSON.stringify(end.choices)).toBeDefined();
    const shared = spawnSync("bash", ["-c", bashLine(byPullRequest!.command!)], { cwd: home.dir, encoding: "utf-8", env: { ...ENV } });
    expect(shared.status, `${shared.stdout}${shared.stderr}`).toBe(0);
    const id8 = fixtureIntentId8(home.dir);
    expect(planWords(home.remote, id8).refunds).toEqual({});
    const bea = cloneOf(home.remote, "bea");
    const took = run(UNIT, ["take", "reporting", "--plan", id8, "--from", home.remote], bea, { ...ENV, AIDLC_SESSION_OVERRIDE: "bea-chat" });
    expect(took.status, took.out).not.toBe(0);
    expect(took.out).toContain("reporting waits on refunds, which is not done yet. It opens once it is done.");
  });
});

// The workspace itself is one of the work's repos (listed at "."): the slice is
// done on its approval alone there, as across repos, and nothing checks its code.
describe("with the workspace listed among the work's repos, the share says the slice done as across repos", () => {
  test("a teammate takes a Unit that waits only on the slice right after the share", () => {
    const billing = codeHost("billing");
    const home = makeHome({ repos: { billing }, dependencies: UNITS.replaceAll("checkout-api", "checkout"), state: SLICE_ON });
    const registryPath = join(home.dir, "aidlc", "spaces", "default", "intents", "intents.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8")) as Array<Record<string, unknown>>;
    registry[0].repos = ["billing", "checkout"];
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    writeFileSync(join(home.dir, "repos.json"), `${JSON.stringify({ repos: [{ name: "billing", url: billing }, { name: "checkout", url: home.remote, path: "." }] }, null, 2)}\n`);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "the workspace is one of the work's repos"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    teamsChosen(home);
    const { end } = leadsChat(home, {
      until: isShare,
      codeRepo: (unit) => unit === "orders" ? [{ repo: "checkout", folder: "." }, { repo: "billing" }]
        : [unit === "refunds" ? { repo: "checkout", folder: "." } : { repo: "billing" }],
    });
    expect(isShare(end), JSON.stringify(end).slice(0, 600)).toBe(true);
    const plan = sharePlan(home);
    const planHost = Object.values(plan.hosts)[0];
    expect(planWords(planHost, plan.id8).orders).toMatchObject({ done: true });
    const took = takeIn("payments", ["reporting", "--plan", plan.id8, "--from", planHost], teamWorkspace({ billing, checkout: home.remote }, "bea"));
    expect(took.status, took.out).toBe(0);
  });
});
