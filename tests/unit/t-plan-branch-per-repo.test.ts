// covers: subcommand:aidlc-unit:share, subcommand:aidlc-unit:push, subcommand:aidlc-state:practices-branch, subcommand:aidlc-orchestrate:team-board, subcommand:aidlc-utility:status, function:planRepoEntry, function:recordIntegrationBranch, function:changesNotInMain, function:resultVerdicts, function:planContents
//
// Each repo of the work has one branch its Units start from and are merged back
// into: the one the team named for that repo under Way of Working
// (`- **Integration branch (<repo>)**: <branch>`), the workspace's own line for
// the workspace itself, else the repo's default branch as the lead's clone has
// it. The share question names each repo's branch and the plan carries it; every
// teammate's clone starts its Unit branch from it and the merge is looked for in
// it, whatever that clone's own default is; a branch the plan names that a
// teammate's remote does not have falls back to the default with one line. The
// lead names another branch in their own words (`practices-branch --repo`), and
// the share question comes back with it. At the share, and on the lead's board
// while it holds, the lead hears when code they have in a repo is not in that
// repo's branch yet; nothing waits on it.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineAskMark } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import * as unitTool from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import {
  cleanupTeamBuild,
  codeGenerated,
  codeHost,
  git,
  GIT_ENV,
  type Home,
  HOME_RECORD,
  inSpace,
  makeHome,
  next,
  ORCH,
  planRefOf,
  planWordAt,
  run,
  sharePlan,
  STATE,
  teamWorkspace,
  tempDir,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// refunds goes in both repos, reporting in billing alone and after refunds.
const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
  "  - name: refunds\n    kind: service\n    repos: [checkout-api, billing]\n    depends_on: []\n" +
  "  - name: reporting\n    kind: service\n    repos: [billing]\n    depends_on: [refunds]\n```\n";
const BRANCHES_SAID = "Work on the Units starts from the main branch in checkout-api and the develop branch in billing, and is merged " +
  "back into the same branch; tell me if one of them should be a different branch.";
const DEVELOP_NOT_FOUND = "The plan says work in billing starts from the develop branch, but I can't find a develop branch on origin, so I " +
  "used main for refunds instead. Let your lead know, so they can check the branch name.";

// The branch a team works on in a repo: one commit main does not have, pushed to the repo's host.
function branchOn(host: string, branch: string): void {
  const dir = join(tempDir(`${branch}-work`), "repo");
  git(tempDir(`${branch}-parent`), ["clone", "-q", host, dir]);
  git(dir, ["config", "user.name", "lead"]);
  git(dir, ["config", "user.email", "lead@example.test"]);
  git(dir, ["switch", "-q", "-c", branch]);
  writeFileSync(join(dir, `${branch.toUpperCase()}.md`), `${branch}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", `${branch} starts`]);
  git(dir, ["push", "-q", "origin", branch]);
}

// The team's lines under Way of Working in a memory layer, as Practices Discovery writes them or a person adds them.
function wayOfWorking(dir: string, file: string, lines: string[], crlf = false): string {
  const path = join(dir, "aidlc", "spaces", "default", "memory", file);
  const body = readFileSync(path, "utf-8").replace(/\r\n/g, "\n")
    .replace("## Way of Working\n", `## Way of Working\n\n${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`);
  writeFileSync(path, crlf ? body.replace(/\n/g, "\r\n") : body);
  return path;
}

// The lead's workspace across checkout-api and billing, billing's team on develop, the lines given in team.md,
// teams chosen, committed and pushed; the plan not shared yet.
function leadsHome(lines: string[], options: { develop?: boolean } = {}): { hosts: Record<string, string>; home: Home } {
  const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
  if (options.develop !== false) branchOn(hosts.billing, "develop");
  const home = makeHome({ repos: hosts, dependencies: UNITS });
  wayOfWorking(home.dir, "team.md", lines);
  const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
  expect(teams.status, teams.out).toBe(0);
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "-m", "teams"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  return { hosts, home };
}

const TEAM_LINES = ["- **Integration branch**: main", "- **Integration branch (billing)**: develop"];

function planRepos(planHost: string, id8: string): Record<string, string | null> {
  const plan = JSON.parse(git(planHost, ["show", `${planRefOf(id8)}:plan.json`])) as { repos: Array<{ name: string; branch: string | null }> };
  return Object.fromEntries(plan.repos.map((repo) => [repo.name, repo.branch]));
}

// A teammate in a workspace of her own takes refunds from the plan, its code generated in both repos.
function refundsBuiltByAlice(hosts: Record<string, string>, id8: string): { alice: string; record: string } {
  const alice = teamWorkspace(hosts, "alice");
  inSpace(alice, "payments");
  const took = run(UNIT, ["take", "refunds", "--plan", id8, "--from", hosts["checkout-api"]], alice);
  expect(took.status, took.out).toBe(0);
  const intents = join(alice, "aidlc", "spaces", "payments", "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
  codeGenerated(alice, record);
  return { alice, record };
}

// A Unit's branch merged into a branch other than main on its host, as a pull request for that branch merges it.
function mergeInto(host: string, branch: string, into: string): void {
  const dir = join(tempDir("merger"), "repo");
  git(tempDir("merger-parent"), ["clone", "-q", host, dir]);
  git(dir, ["config", "user.name", "reviewer"]);
  git(dir, ["config", "user.email", "reviewer@example.test"]);
  git(dir, ["switch", "-q", into]);
  git(dir, ["fetch", "-q", "origin", branch]);
  git(dir, ["merge", "-q", "--no-ff", "-m", `merge ${branch}`, `origin/${branch}`]);
  git(dir, ["push", "-q", "origin", into]);
}

const isAncestor = (dir: string, older: string, newer: string): boolean =>
  spawnSync("git", ["-C", dir, "merge-base", "--is-ancestor", older, newer], { env: GIT_ENV }).status === 0;

describe("the share names each repo's branch and the plan carries it", () => {
  test("a repo the team named a branch for: the share question says it, and the plan names it, not the clone's default", () => {
    const { home } = leadsHome(TEAM_LINES);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
    const plan = sharePlan(home);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8)).toMatchObject({ "checkout-api": "main", billing: "develop" });
  });

  test("with the workspace itself listed among the repos, its branch is the workspace's own line", () => {
    const billing = codeHost("billing");
    const home = makeHome({ repos: { billing }, dependencies: UNITS.replaceAll("checkout-api", "checkout") });
    git(home.dir, ["push", "-q", "origin", "main:develop"]);
    const registryPath = join(home.dir, "aidlc", "spaces", "default", "intents", "intents.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8")) as Array<Record<string, unknown>>;
    registry[0].repos = ["billing", "checkout"];
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    writeFileSync(join(home.dir, "repos.json"), `${JSON.stringify({ repos: [{ name: "billing", url: billing }, { name: "checkout", url: home.remote, path: "." }] }, null, 2)}\n`);
    wayOfWorking(home.dir, "team.md", ["- **Integration branch**: develop"]);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams, the workspace one of the work's repos"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8)).toMatchObject({ checkout: "develop", billing: "main" });
    // Naming the workspace's own repository writes a line of its own; the plain line, which says where AI-DLC's
    // records and the plan go, stays as it is.
    git(home.dir, ["push", "-q", "origin", "main:release"]);
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", "checkout", "--branch", "release"], home.dir).status).toBe(0);
    const team = readFileSync(join(home.dir, "aidlc", "spaces", "default", "memory", "team.md"), "utf-8");
    expect(team).toContain("- **Integration branch**: develop\n");
    expect(team).toContain("- **Integration branch (checkout)**: release\n");
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8)).toMatchObject({ checkout: "release", billing: "main" });
  });

  test("a repo the lead has no copy of, that the work names no branch for, is said as its default branch", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    renameSync(join(home.dir, "billing"), join(tempDir("billing-aside"), "billing"));
    expect(unitTool.shareBranchLines(home.dir)[0]).toBe("Work on the Units starts from the main branch in checkout-api and the " +
      "default branch in billing, and is merged back into the same branch; tell me if one of them should be a different branch.");
  });
});

describe("a teammate's clone follows the branch the plan names", () => {
  test("the Unit's branch starts from that branch and its merge there is seen, though the clone's default is main", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(pushed.out).not.toContain(DEVELOP_NOT_FOUND);
    const billing = join(alice, "billing");
    expect(git(billing, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).toBe("origin/main");
    expect(isAncestor(billing, "origin/develop", "refunds"), "refunds in billing starts from develop").toBe(true);
    // Each repo merges it into its own branch: checkout-api into main, billing into develop.
    mergeInto(hosts["checkout-api"], "refunds", "main");
    mergeInto(hosts.billing, "refunds", "develop");
    next(home.dir);
    expect(planWordAt(plan, "refunds")?.verdicts).toEqual([
      expect.objectContaining({ repo: "checkout-api", merged: true }),
      expect.objectContaining({ repo: "billing", merged: true }),
    ]);
  });

  test("a branch the plan names that the teammate's remote does not have: the Unit starts from the default, and the push says so once", () => {
    const { hosts, home } = leadsHome(TEAM_LINES, { develop: false });
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(pushed.out).toContain(DEVELOP_NOT_FOUND);
    expect(isAncestor(join(alice, "billing"), "origin/main", "refunds")).toBe(true);
  });
});

describe("the lead names a repo's branch in their own words", () => {
  test("practices-branch --repo writes the line, replaces it, keeps CRLF, and says where it is", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    const path = wayOfWorking(home.dir, "team.md", ["<!-- the team's lines -->"], true);
    const wrote = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir);
    expect(wrote.status, wrote.out).toBe(0);
    expect(wrote.json?.line).toBe("Noted: work on the Units in billing starts from the develop branch and is merged back into it. I wrote it " +
      "as the \"Integration branch (billing)\" line in aidlc/spaces/default/memory/team.md; to use another branch, tell me or change it there.");
    const again = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "release"], home.dir);
    expect(again.status, again.out).toBe(0);
    const team = readFileSync(path, "utf-8");
    expect(team.match(/Integration branch \(billing\)/g)).toHaveLength(1);
    expect(team).toContain("- **Integration branch (billing)**: release\r\n");
    expect(team.replace(/\r\n/g, "")).not.toContain("\n");
  });

  test("a line whose value a person wrapped onto the next line is replaced whole", () => {
    const { home } = leadsHome(["- **Integration branch**: main", "- **Integration branch (billing)**: develop", "  for now"]);
    const wrote = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "release"], home.dir);
    expect(wrote.status, wrote.out).toBe(0);
    const team = readFileSync(join(home.dir, "aidlc", "spaces", "default", "memory", "team.md"), "utf-8");
    expect(team).toContain("- **Integration branch (billing)**: release\n");
    expect(team).not.toContain("for now");
  });

  test("the line goes where a narrower layer already names that repo, and the wrong forms are the agent's to fix", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    const project = wayOfWorking(home.dir, "project.md", ["- **Integration branch (billing)**: main"]);
    const wrote = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir);
    expect(wrote.status, wrote.out).toBe(0);
    expect(readFileSync(project, "utf-8")).toContain("- **Integration branch (billing)**: develop");
    expect(String(wrote.json?.line)).toContain("aidlc/spaces/default/memory/project.md");
    for (const args of [["--repo", "billing", "--none"], ["--repo", "bill ing", "--branch", "develop"], ["--repo", "ledger", "--branch", "develop"]]) {
      expect(run(STATE, ["practices-branch", "--file", "team.md", ...args], home.dir).status, args.join(" ")).not.toBe(0);
    }
  });

  test("after the lead names another branch, the share question comes back naming it", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    const first = next(home.dir);
    expect(String(first.question), JSON.stringify(first).slice(0, 600)).toContain("the main branch in checkout-api and in billing");
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir).status).toBe(0);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
  });
});

describe("what the share question says of the lead's own copies", () => {
  test("a copy on another branch its remote has, with no team line, is named; a Unit's branch or a branch only here is not", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    git(join(home.dir, "billing"), ["switch", "-q", "develop"]);
    expect(String(next(home.dir).question)).toContain("Your copy of billing is on the develop branch at the moment.");
    // A Unit's own branch, on the remote too, is the lead's work on that Unit, not the team's branch.
    const unitBranch = leadsHome(["- **Integration branch**: main"]).home;
    git(join(unitBranch.dir, "billing"), ["switch", "-q", "-c", "refunds"]);
    git(join(unitBranch.dir, "billing"), ["push", "-q", "origin", "refunds"]);
    expect(String(next(unitBranch.dir).question)).not.toContain("Your copy of billing is on");
    const onlyHere = leadsHome(["- **Integration branch**: main"]).home;
    git(join(onlyHere.dir, "billing"), ["switch", "-q", "-c", "my-work"]);
    expect(String(next(onlyHere.dir).question)).not.toContain("Your copy of billing is on");
  });

  test("a branch the team named that the lead's copy has not seen on its remote is said, and kept", () => {
    const { home } = leadsHome(["- **Integration branch**: main", "- **Integration branch (billing)**: develp"]);
    expect(String(next(home.dir).question)).toContain("I can't see a develp branch on origin for billing, so your teammates would " +
      "start from its default branch instead. If the name is a typo, tell me the right one; if you haven't pushed it yet, push it before they start.");
    const plan = sharePlan(home);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8).billing).toBe("develp");
  });
});

describe("code the lead has in a repo that is not in its branch yet", () => {
  // The files refunds's billing part claims, as Code Generation's manifest at the lead's project names them.
  function refundsManifest(home: Home): void {
    const stage = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "construction", "refunds", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "refunds", version: 1, writes: [{ repo: "billing", path: "lib/refund.ts" }],
    }, null, 2)}\n`);
  }
  // The lead built refunds's billing part on develop here: two commits not pushed.
  function leadsCommits(home: Home): void {
    const billing = join(home.dir, "billing");
    git(billing, ["switch", "-q", "develop"]);
    mkdirSync(join(billing, "lib"), { recursive: true });
    for (const n of [1, 2]) {
      writeFileSync(join(billing, "lib", "refund.ts"), `export const refund = ${n};\n`);
      git(billing, ["add", "-A"]);
      git(billing, ["commit", "-q", "-m", `refund ${n}`]);
    }
    refundsManifest(home);
  }
  const COMMITS_NOT_IN_DEVELOP = "In billing, 2 commits you have here aren't in the develop branch your teammates start from yet, so anyone who " +
    "takes a Unit there starts without them.";

  test("the share question says so once with the way out, the share goes on, and the board says it until they are there", () => {
    const { home } = leadsHome(TEAM_LINES);
    leadsCommits(home);
    const asked = String(next(home.dir).question);
    expect(asked).toContain(COMMITS_NOT_IN_DEVELOP);
    expect(asked).toContain("Get them into that branch first if your teammates need them, or share now as it is.");
    sharePlan(home);
    const board = run(ORCH, ["team-board"], home.dir);
    expect(board.status, board.out).toBe(0);
    expect(board.out).toContain(COMMITS_NOT_IN_DEVELOP);
    expect(board.out).not.toContain("or share now as it is");
    git(join(home.dir, "billing"), ["push", "-q", "origin", "develop"]);
    expect(run(ORCH, ["team-board"], home.dir).out).not.toContain(COMMITS_NOT_IN_DEVELOP);
  });

  test("a copy on main whose main is ahead of the team's branch by changes outside the Units' files says nothing", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const seed = join(tempDir("main-ahead"), "repo");
    git(tempDir("main-ahead-parent"), ["clone", "-q", hosts.billing, seed]);
    git(seed, ["config", "user.name", "lead"]);
    git(seed, ["config", "user.email", "lead@example.test"]);
    writeFileSync(join(seed, "README.md"), "# billing, ahead\n");
    git(seed, ["commit", "-q", "-am", "readme"]);
    git(seed, ["push", "-q", "origin", "main"]);
    git(join(home.dir, "billing"), ["pull", "-q", "--ff-only"]);
    refundsManifest(home);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
    expect(String(asked.question)).not.toContain("commits you have here");
  });

  test("changes the lead has not committed in a repo are said alone, and beside a commit in the same sentence", () => {
    const alone = leadsHome(TEAM_LINES).home;
    refundsManifest(alone);
    git(join(alone.dir, "billing"), ["switch", "-q", "develop"]);
    writeFileSync(join(alone.dir, "billing", "README.md"), "# billing, changed here\n");
    expect(String(next(alone.dir).question)).toContain("In billing, your changes to 1 file (changed: README.md) aren't committed yet, " +
      "so anyone who takes a Unit there starts without them.");
    const both = leadsHome(TEAM_LINES).home;
    const billing = join(both.dir, "billing");
    git(billing, ["switch", "-q", "develop"]);
    mkdirSync(join(billing, "lib"), { recursive: true });
    writeFileSync(join(billing, "lib", "refund.ts"), "export const refund = 1;\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "refund"]);
    writeFileSync(join(billing, "README.md"), "# billing, changed here\n");
    refundsManifest(both);
    expect(String(next(both.dir).question)).toContain("In billing, 1 commit you have here and your changes to 1 file (changed: " +
      "README.md) aren't in the develop branch your teammates start from yet, so anyone who takes a Unit there starts without them.");
  });

  test("the lead's commits squashed into the team's branch on its host say nothing, though the copy keeps its own commits", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    leadsCommits(home);
    const billing = join(home.dir, "billing");
    git(billing, ["push", "-q", "origin", "HEAD:refund-work"]);
    // Their pull request squashed into develop on the host; their copy stays on its own two commits.
    const merger = join(tempDir("squash-develop"), "repo");
    git(tempDir("squash-develop-parent"), ["clone", "-q", "--branch", "develop", hosts.billing, merger]);
    git(merger, ["config", "user.name", "reviewer"]);
    git(merger, ["config", "user.email", "reviewer@example.test"]);
    git(merger, ["fetch", "-q", "origin", "refund-work"]);
    git(merger, ["merge", "-q", "--squash", "origin/refund-work"]);
    git(merger, ["commit", "-q", "-m", "refund (squashed)"]);
    git(merger, ["push", "-q", "origin", "develop"]);
    git(billing, ["fetch", "-q", "origin"]);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
    expect(String(asked.question)).not.toContain("you have here aren't in the develop branch");
  });
});

describe("the lines that name a repo's branch today name the plan's", () => {
  test("status after Build and Test began names the branch the plan names for billing", () => {
    const { home } = leadsHome(TEAM_LINES);
    sharePlan(home);
    const billing = join(home.dir, "billing");
    writeFileSync(join(billing, "NOTES.md"), "not pushed\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "a note"]);
    const statePath = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \[ \] build-and-test /m, "- [-] build-and-test "));
    const status = run(UTILITY, ["status"], home.dir);
    expect(status.status, status.out).toBe(0);
    expect(status.out).toContain("In billing, 1 commit here is not pushed, so develop there does not have it.");
  });

  test("a repo's line alone in team.md is no words to read for the workspace's own branch: the share is asked at once", () => {
    const { home } = leadsHome(["- **Integration branch (billing)**: develop"]);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(shared.json?.shared, shared.out).toBe(true);
  });

  test("the plain line's own form still refuses a second plain line beside a repo's line", () => {
    const { home } = leadsHome(TEAM_LINES);
    const plain = run(STATE, ["practices-branch", "--file", "team.md", "--branch", "develop"], home.dir);
    expect(plain.status, plain.out).not.toBe(0);
    expect(String(plain.json?.error)).toContain("already has an \"Integration branch:\" line under \"Way of Working\"");
  });
});

// The other readers of a repo's branch: each reads the plan's branch as the push and the merge check do.
describe("every other reader of a repo's branch follows the plan's", () => {
  // refunds built by a teammate, pushed, and merged into each repo's own branch on its host; the lead's look counts it.
  function refundsMerged(): { hosts: Record<string, string>; home: Home; plan: ReturnType<typeof sharePlan>; alice: string } {
    const { hosts, home } = leadsHome(TEAM_LINES);
    // The lead's own copy of billing on develop before the merge, as a lead working there would be.
    git(join(home.dir, "billing"), ["switch", "-q", "develop"]);
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeInto(hosts["checkout-api"], "refunds", "main");
    mergeInto(hosts.billing, "refunds", "develop");
    next(home.dir);
    expect(planWordAt(plan, "refunds")).toMatchObject({ done: true });
    return { hosts, home, plan, alice };
  }

  test("a pull request the lead names as a Unit's build, merged into the repo's branch, reads merged", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const dir = join(tempDir("partner"), "repo");
    git(tempDir("partner-parent"), ["clone", "-q", hosts.billing, dir]);
    git(dir, ["config", "user.name", "partner"]);
    git(dir, ["config", "user.email", "partner@example.test"]);
    git(dir, ["switch", "-q", "-c", "partner-work", "origin/develop"]);
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "reporting.ts"), "export const reporting = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Reporting"]);
    git(dir, ["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
    git(dir, ["switch", "-q", "develop"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Reporting (#7)", "partner-work"]);
    git(dir, ["push", "-q", "origin", "develop"]);
    const named = run(UNIT, ["merged", "reporting", "--repo", "billing", "--pull-request", "7", "--person-words",
      "pull request 7 in billing is the partner's build of reporting"], home.dir);
    expect(named.status, named.out).toBe(0);
    next(home.dir);
    expect(planWordAt(plan, "reporting")).toMatchObject({ verdicts: [expect.objectContaining({ repo: "billing", merged: true })] });
  });

  test("bringing the lead's copies up to date brings each repo's own branch, the one its Units were merged into", () => {
    const { home } = refundsMerged();
    const billing = join(home.dir, "billing");
    expect(git(billing, ["rev-parse", "develop"])).not.toBe(git(billing, ["rev-parse", "origin/develop"]));
    const caught = run(UNIT, ["catch-up"], home.dir);
    expect(caught.status, caught.out).toBe(0);
    expect(git(billing, ["rev-parse", "develop"])).toBe(git(billing, ["rev-parse", "origin/develop"]));
  });

  test("a Unit started early on another that is then merged into the repo's branch is offered the move onto that branch", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const dana = teamWorkspace(hosts, "dana");
    inSpace(dana, "data");
    const took = run(UNIT, ["take", "reporting", "--plan", plan.id8, "--from", hosts["checkout-api"], "--early"], dana);
    expect(took.status, took.out).toBe(0);
    mergeInto(hosts["checkout-api"], "refunds", "main");
    mergeInto(hosts.billing, "refunds", "develop");
    next(home.dir);
    const offered = next(dana);
    expect(String(offered.question), JSON.stringify(offered).slice(0, 600)).toContain("refunds is merged into develop.");
  });

  test("a change on the repo's branch to a file the Unit changes, under a branch made where the teammate was, is marked at the push", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const alice = teamWorkspace(hosts, "alice");
    const billing = join(alice, "billing");
    git(billing, ["switch", "-q", "develop"]);
    // Someone else's change to the Unit's file lands on develop after her copy of it.
    const other = join(tempDir("carol"), "repo");
    git(tempDir("carol-parent"), ["clone", "-q", "--branch", "develop", hosts.billing, other]);
    git(other, ["config", "user.name", "carol"]);
    git(other, ["config", "user.email", "carol@example.test"]);
    mkdirSync(join(other, "lib"), { recursive: true });
    writeFileSync(join(other, "lib", "refund.ts"), "export const refund = 0;\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "carol: refund"]);
    git(other, ["push", "-q", "origin", "develop"]);
    inSpace(alice, "payments");
    const took = run(UNIT, ["take", "refunds", "--plan", plan.id8, "--from", hosts["checkout-api"]], alice);
    expect(took.status, took.out).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    codeGenerated(alice, join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!));
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const head = git(billing, ["rev-parse", "refs/heads/refunds"]);
    expect(engineAskMark(alice, unitTool.mainMovedMark("refunds", head))).not.toBeNull();
  });

  test("a teammate back on their clone's default, which has commits the plan's branch lacks, is not taken for a build of its own", () => {
    const host = codeHost("billing");
    branchOn(host, "develop");
    const dir = join(tempDir("bea-billing"), "billing");
    git(tempDir("bea-billing-parent"), ["clone", "-q", host, dir]);
    git(dir, ["config", "user.name", "bea"]);
    git(dir, ["config", "user.email", "bea@example.test"]);
    git(dir, ["switch", "-q", "-c", "refunds", "origin/develop"]);
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "refund.ts"), "export const refund = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "refunds"]);
    git(dir, ["push", "-q", "origin", "refunds"]);
    // main moves on with a release develop does not have, and they switch back to it themselves.
    git(dir, ["switch", "-q", "main"]);
    writeFileSync(join(dir, "RELEASE.md"), "release\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "release"]);
    git(dir, ["push", "-q", "origin", "main"]);
    expect(unitTool.unitBuildOwnBranch(dir, "refunds", "origin/develop")).toBeNull();
  });

  test("a teammate's fork clone, the plan's repository as upstream: bringing the repo's branch into the Unit fetches it from there", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const alice = teamWorkspace(hosts, "alice");
    const billing = join(alice, "billing");
    git(billing, ["switch", "-q", "develop"]);
    // Her own fork of billing as origin, the team's repository as upstream, as a fork's clone has them.
    const fork = join(tempDir("alice-fork"), "billing.git");
    git(join(fork, ".."), ["clone", "-q", "--bare", hosts.billing, fork]);
    git(billing, ["remote", "rename", "origin", "upstream"]);
    git(billing, ["remote", "add", "origin", fork]);
    git(billing, ["fetch", "-q", "origin"]);
    const other = join(tempDir("carol-fork-case"), "repo");
    git(tempDir("carol-fork-case-parent"), ["clone", "-q", "--branch", "develop", hosts.billing, other]);
    git(other, ["config", "user.name", "carol"]);
    git(other, ["config", "user.email", "carol@example.test"]);
    mkdirSync(join(other, "lib"), { recursive: true });
    writeFileSync(join(other, "lib", "refund.ts"), "export const refund = 0;\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "carol: refund"]);
    git(other, ["push", "-q", "origin", "develop"]);
    inSpace(alice, "payments");
    const took = run(UNIT, ["take", "refunds", "--plan", plan.id8, "--from", hosts["checkout-api"]], alice);
    expect(took.status, took.out).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    codeGenerated(alice, join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!));
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    const head = git(billing, ["rev-parse", "refs/heads/refunds"]);
    expect(engineAskMark(alice, unitTool.mainMovedMark("refunds", head))).not.toBeNull();
    const merged = run(UNIT, ["push", "--merge-main"], alice);
    expect(merged.out).not.toContain("could not be fetched");
  });

  test("a teammate with no build of the work reads a Unit merged into the repo's branch as done when they take the one after it", () => {
    const { hosts, home } = leadsHome(TEAM_LINES);
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeInto(hosts["checkout-api"], "refunds", "main");
    mergeInto(hosts.billing, "refunds", "develop");
    // Before the lead's next step writes it on the plan.
    const dana = teamWorkspace(hosts, "dana");
    inSpace(dana, "data");
    const took = run(UNIT, ["take", "reporting", "--plan", plan.id8, "--from", hosts["checkout-api"]], dana);
    expect(took.status, took.out).toBe(0);
  });
});

describe("what holds the board line and the read words", () => {
  test("the board stops saying it once no Unit in that repo is left for someone to take", () => {
    const { home } = leadsHome(TEAM_LINES);
    const billing = join(home.dir, "billing");
    git(billing, ["switch", "-q", "develop"]);
    mkdirSync(join(billing, "lib"), { recursive: true });
    writeFileSync(join(billing, "lib", "refund.ts"), "export const refund = 1;\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "refund"]);
    const stage = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "construction", "refunds", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "refunds", version: 1, writes: [{ repo: "billing", path: "lib/refund.ts" }],
    }, null, 2)}\n`);
    sharePlan(home);
    const line = "In billing, 1 commit you have here isn't in the develop branch your teammates start from yet, so anyone who " +
      "takes a Unit there starts without it.";
    expect(run(ORCH, ["team-board"], home.dir).out).toContain(line);
    expect(run(UNIT, ["assign", "--here", "refunds,reporting"], home.dir).status).toBe(0);
    expect(run(ORCH, ["team-board"], home.dir).out).not.toContain(line);
  });

  test("words read once as naming no branch are not sent back to the agent when a repo's line is written beside them", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    branchOn(hosts.billing, "develop");
    const home = makeHome({ repos: hosts, dependencies: UNITS });
    wayOfWorking(home.dir, "team.md", ["We work on short-lived branches and review every change."]);
    // The agent read those words as naming no branch, before teams were chosen.
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--none"], home.dir).status).toBe(0);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const wrote = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir);
    expect(wrote.status, wrote.out).toBe(0);
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCHES_SAID);
  });
});

describe("the share-again question when a repo's branch changes after the share", () => {
  const BRANCH_CHANGE_ASKED = "The plan in checkout-api still says work in billing starts from the main branch, but that has since changed to the " +
    "develop branch. Do you want me to share the plan again, so everyone who takes a Unit in billing from now on starts from " +
    "develop? Nothing is added to a branch or to your files.";
  const STARTED = "Units already started in billing keep the branch they started from, and count as merged once they are in develop.";

  test("asked once with the change, and the share again writes the new branch", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    const plan = sharePlan(home);
    const noted = run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir);
    expect(noted.status, noted.out).toBe(0);
    expect(String(noted.json?.line)).toStartWith("Noted: once you share the plan again, work on the Units in billing starts from the " +
      "develop branch and is merged back into it.");
    const asked = next(home.dir);
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toContain(BRANCH_CHANGE_ASKED);
    expect(String(asked.question)).not.toContain(STARTED);
    // Not taken up: the next step does not ask it again.
    expect(String(next(home.dir).question ?? "")).not.toContain(BRANCH_CHANGE_ASKED);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8).billing).toBe("develop");
  });

  test("two repos changed at once: one question names both, and the share again writes both", () => {
    const { hosts, home } = leadsHome(["- **Integration branch**: main"]);
    branchOn(hosts["checkout-api"], "release");
    git(join(home.dir, "checkout-api"), ["fetch", "-q", "origin"]);
    const plan = sharePlan(home);
    for (const [repo, branch] of [["billing", "develop"], ["checkout-api", "release"]]) {
      expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", repo, "--branch", branch], home.dir).status).toBe(0);
    }
    const asked = String(next(home.dir).question);
    expect(asked).toStartWith("The plan in checkout-api still says work starts from the main branch in ");
    for (const part of ["develop in billing", "release in checkout-api", "Do you want me to share the plan again, so everyone who takes a " +
      "Unit there from now on starts from the new branches? Nothing is added to a branch or to your files."]) expect(asked).toContain(part);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(planRepos(Object.values(plan.hosts)[0], plan.id8)).toMatchObject({ "checkout-api": "release", billing: "develop" });
  });

  test("with a Unit in that repo already pushed, it says where that Unit stands; one taken and not pushed starts from the new branch", () => {
    const { hosts, home } = leadsHome(["- **Integration branch**: main"]);
    const plan = sharePlan(home);
    const { alice } = refundsBuiltByAlice(hosts, plan.id8);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    next(home.dir);
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir).status).toBe(0);
    expect(String(next(home.dir).question)).toContain(STARTED);
    const notPushed = leadsHome(["- **Integration branch**: main"]);
    const planToo = sharePlan(notPushed.home);
    refundsBuiltByAlice(notPushed.hosts, planToo.id8);
    next(notPushed.home.dir);
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], notPushed.home.dir).status)
      .toBe(0);
    const asked = String(next(notPushed.home.dir).question);
    expect(asked).toContain(BRANCH_CHANGE_ASKED);
    expect(asked).not.toContain(STARTED);
  });

  test("the lead's code that the new branch lacks is said at the share-again question, counted against the new branch", () => {
    const { home } = leadsHome(["- **Integration branch**: main"]);
    const billing = join(home.dir, "billing");
    mkdirSync(join(billing, "lib"), { recursive: true });
    writeFileSync(join(billing, "lib", "refund.ts"), "export const refund = 1;\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "refund"]);
    git(billing, ["push", "-q", "origin", "main"]);
    const stage = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "construction", "refunds", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "refunds", version: 1, writes: [{ repo: "billing", path: "lib/refund.ts" }],
    }, null, 2)}\n`);
    sharePlan(home);
    expect(run(STATE, ["practices-branch", "--file", "team.md", "--repo", "billing", "--branch", "develop"], home.dir).status).toBe(0);
    const asked = String(next(home.dir).question);
    expect(asked).toContain(BRANCH_CHANGE_ASKED);
    expect(asked).toContain("In billing, 1 commit you have here isn't in the develop branch your teammates start from yet, so anyone " +
      "who takes a Unit there starts without it.");
  });
});
