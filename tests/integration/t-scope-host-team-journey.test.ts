// covers: subcommand:aidlc-unit:take, subcommand:aidlc-unit:push, subcommand:aidlc-unit:release, subcommand:aidlc-unit:assign, function:checkTeamResults, function:unitMergeVerdict, function:localRepoOverrideLines
//
// The build-out's journey (#2410, section 3), on every tool's tree, in one piece
// of work. The home is the lead's clone on Claude Code, every Unit open for any
// team; each team works in its own clone, in its own space, with its own tool's
// tree, through that tool's own hooks: it is offered the open Units, takes its
// own, builds it with the agent stand-in (every stage, its gate and the code
// plan approved by the person), pushes it, and its repos merge their own way
// (squash, merge commit, rebase). One team keeps its repos outside the
// workspace, in its own repos.local.json. The home sees every merge, records
// each Unit done, opens the Unit that waited, and runs Build and Test once
// every Unit is in. The home's plan skips the NFR and infrastructure
// stages, as t-scope-host-* journeys skip design stages, so each build walks
// Functional Design and Code Generation.
//
// The teams reach their Units by the routes the live runs took, where a bare
// `next` once passed while those routes broke (x2783-s9): opencode's bare
// /aidlc through its skill's status probe and `next --resume`; a teammate's
// first line in words; a new chat's words at the push question; a take whose
// repo is not checked out yet; a fresh clone's offer after a merge; the lead's
// look at the board between a merge and the step that records it. They come in
// the order they were fixed, so on an older engine the journey stops at the
// first route it still breaks. The cases after the journey are routes of their
// own: the lead's project building a Unit while a team's Unit merges, a team's
// next Unit asked for in the chat of its pushed build, and a take of a Unit
// someone else took, a take given back and the lead's board, and a teammate's
// own ask to bring main into their ended, pushed build or push it to their fork.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { type HostName, hostFor, OpencodeScopeHost } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript, type StandInOptions } from "../harness/scope-run.ts";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeHost,
  GIT_ENV,
  git,
  type Home,
  homeState,
  inSpace,
  makeHome,
  mergeOnHost,
  type PlanHome,
  planWordAt,
  recordAt,
  run,
  sharePlan,
  STATE,
  tempDir,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(60 * 60_000);
// opencode's host keeps a worker for its plugin; it goes with the clones.
const opened: OpencodeScopeHost[] = [];
afterAll(() => {
  for (const host of opened) host.dispose();
  cleanupTeamBuild();
});

type Tool = "claude" | HostName;
type Merge = "squash" | "merge" | "rebase";

interface Plan {
  unit: string;
  team: string;
  tool: Tool;
  person: string;
  repos: Array<{ repo: string; merge: Merge }>;
  dependsOn?: string;
}

// The checkout example's three Units, and four more so every tool's tree has a
// team of its own.
const PLAN: readonly Plan[] = [
  { unit: "search", team: "discovery", tool: "opencode", person: "dora", repos: [{ repo: "checkout-web", merge: "squash" }] },
  { unit: "receipts", team: "finance", tool: "copilot", person: "frank", repos: [{ repo: "checkout-api", merge: "rebase" }] },
  { unit: "checkout-ui", team: "web", tool: "codex", person: "wendy", repos: [{ repo: "checkout-web", merge: "rebase" }] },
  { unit: "refunds", team: "payments", tool: "kiro", person: "alice", repos: [{ repo: "checkout-api", merge: "squash" }, { repo: "billing", merge: "merge" }] },
  { unit: "alerts", team: "ops", tool: "kiro-ide", person: "omar", repos: [{ repo: "billing", merge: "squash" }] },
  { unit: "ledger", team: "platform", tool: "claude", person: "pat", repos: [{ repo: "checkout-api", merge: "merge" }] },
  { unit: "reporting", team: "data", tool: "cursor", person: "dana", repos: [{ repo: "billing", merge: "rebase" }], dependsOn: "refunds" },
];
const FIRST = PLAN.filter((p) => p.dependsOn === undefined);
const plan = (unit: string): Plan => PLAN.find((p) => p.unit === unit)!;

const UNIT_ASKS = new Set(["unit-take", "unit-push", "unit-amend", "unit-signoff"]);

// The lead's project at the first Construction step, its plan skipping the
// NFR and infrastructure stages, with the lead's tree, teams chosen and every
// Unit open but those the lead asks to build `here`: committed and pushed, as
// the lead shares it.
function leadsProject(hosts: Record<string, string>, units: readonly Plan[], here: string[] = []): { home: Home & PlanHome } {
  const dependencies = "# Unit dependencies\n\n```yaml\nunits:\n" +
    units.map((p) => `  - name: ${p.unit}\n    kind: service\n    repos: [${p.repos.map((r) => r.repo).join(", ")}]\n    depends_on: [${p.dependsOn ?? ""}]\n`).join("") +
    "```\n";
  const state = homeState().replace(/^- \[ \] (nfr-requirements|nfr-design|infrastructure-design) (\S+) EXECUTE$/gm, "- [ ] $1 $2 SKIP");
  const home = makeHome({ repos: hosts, dependencies, state });
  cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
  expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  const shared = sharePlan(home);
  // Once the plan is shared, the lead asks to build a Unit here.
  if (here.length > 0) {
    const built = run(UNIT, ["assign", "--here", here.join(","), "--person-words", `we build ${here.join(" and ")} here`], home.dir);
    expect(built.status, built.out).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "built here"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
  }
  return { home: shared };
}

interface Team {
  plan: Plan;
  dir: string;
  agent: AgentStandIn;
  person: PersonScript;
}

// A teammate's clone of the workspace with their own tool's tree laid in beside
// its files, switched to their team's space so a take there builds there, and
// their clones of the Unit's repos: under the workspace, or, with `elsewhere`,
// in a folder of their own that their repos.local.json names. A repo in
// `without` is not checked out yet.
function teamClone(home: Home, hosts: Record<string, string>, plan: Plan, opts: { elsewhere?: boolean; without?: string[] } = {}): Team {
  const dir = cloneOf(home.remote, plan.person);
  cpSync(join(REPO_ROOT, "dist", plan.tool), dir, { recursive: true, force: false, errorOnExist: false });
  const folders = new Map<string, string>();
  const own = opts.elsewhere === true ? tempDir(`${plan.person}-src`) : null;
  for (const { repo } of plan.repos.filter((r) => !(opts.without ?? []).includes(r.repo))) {
    if (own === null) {
      cloneCode(hosts[repo], dir, repo, plan.person);
      continue;
    }
    git(own, ["clone", "-q", hosts[repo], join(own, repo)]);
    git(join(own, repo), ["config", "user.name", plan.person]);
    git(join(own, repo), ["config", "user.email", `${plan.person}@example.test`]);
    folders.set(repo, relative(dir, join(own, repo)));
  }
  if (own !== null) {
    mkdirSync(join(dir, "aidlc"), { recursive: true });
    writeFileSync(join(dir, "aidlc", "repos.local.json"), `${JSON.stringify({
      repos: plan.repos.map(({ repo }) => ({ name: repo, path: join(own, repo).replace(/\\/g, "/") })),
    }, null, 2)}\n`);
  }
  inSpace(dir, plan.team);
  const host = hostFor(plan.tool, dir, GIT_ENV);
  if (host instanceof OpencodeScopeHost) opened.push(host);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: [plan.unit],
    codeRepo: () => plan.repos.map(({ repo }) => ({ repo, folder: folders.get(repo) })),
    until: (d: Directive) => d.kind === "ask" && UNIT_ASKS.has(String(d.ask_type)),
  });
  host.sessionStart("startup");
  return { plan, dir, agent, person };
}

// The person picks a choice of a Unit question, and the agent runs its command.
function pick(team: { agent: AgentStandIn; person: PersonScript }, d: Directive, label: string): Record<string, unknown> {
  const choices = (d.choices as Array<{ label: string; command?: string }> | undefined) ?? [];
  const choice = choices.find((c) => c.label === label);
  expect(choice?.command, `${label} in ${JSON.stringify(d)}`).toBeString();
  team.person.pick(String(d.question), choices.map((c) => c.label), label);
  // As the agent types it on opencode on Windows, whose shell is cmd.exe: its skill has single-quoted words put
  // in double quotes.
  const typed = team.agent.host instanceof OpencodeScopeHost && process.platform === "win32"
    ? choice!.command!.replaceAll("'", '"')
    : choice!.command!;
  const ran = team.agent.host.bash(typed);
  expect(ran.status, ran.stdout + ran.stderr).toBe(0);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
}

// The take offer's choice that starts a Unit.
function startChoice(offer: Directive, unit: string): { label: string; command: string } {
  const choice = ((offer.choices as Array<{ label: string; command?: string }> | undefined) ?? [])
    .find((c) => c.label === `Start ${unit}`);
  expect(choice?.command, `Start ${unit} in ${JSON.stringify(offer)}`).toBeString();
  return choice as { label: string; command: string };
}

// The team takes the Unit it was offered and builds it to the push question.
function takeAndBuild(team: Team, offer: Directive, unit = team.plan.unit): { took: Record<string, unknown>; end: Directive } {
  expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
  const took = pick(team, offer, startChoice(offer, unit).label);
  const end = team.agent.drive(team.agent.next());
  expect(end.ask_type, JSON.stringify(end)).toBe("unit-push");
  return { took, end };
}

// A team's whole turn: offered its Unit at `/aidlc`, takes it, builds it to the
// push question, and pushes.
function takeBuildPush(team: Team): { took: Record<string, unknown>; pushed: Record<string, unknown> } {
  team.person.say("/aidlc");
  const { took, end } = takeAndBuild(team, team.agent.next());
  return { took, pushed: pick(team, end, "Push") };
}

// opencode's skill enters a bare /aidlc through a read-only status probe and
// carries on the work it reports with `next --resume` ("Bare session re-entry
// on opencode"). In a fresh clone of the lead's workspace the probe lists the
// lead's work, and the live agent carried it on.
function opencodeBareEntry(team: Team): Directive {
  team.person.say("/aidlc");
  const probe = team.agent.host.bash(`bun ${team.agent.host.dir}/tools/aidlc.ts --status`);
  expect(probe.status, probe.stdout + probe.stderr).toBe(0);
  return team.agent.next("--resume");
}

// The agent reads words that only ask for the work to go on against the print
// they got: it takes the print's own way on, a bare `next`, and drives from there.
function goOn(who: { agent: AgentStandIn }, said: Directive): Directive {
  if (said.kind !== "print") return said;
  expect(String(said.message), `no way for the work to go on in ${JSON.stringify(said)}`)
    .toMatch(/run `[^`]*orchestrate\.ts next` with nothing after it/);
  return who.agent.drive(who.agent.next());
}

// The person picks a choice whose command prints words, not a result, and the agent runs it.
function choose(team: Team, question: string, choices: Array<{ label: string; command?: string }>, label: string): string {
  const choice = choices.find((c) => c.label === label);
  expect(choice?.command, `${label} in ${JSON.stringify(choices)}`).toBeString();
  team.person.pick(question, choices.map((c) => c.label), label);
  const ran = team.agent.host.bash(choice!.command!);
  expect(ran.status, ran.stdout + ran.stderr).toBe(0);
  return ran.stdout;
}

// The lead's chat at the home; the journey ends at the first step after Build
// and Test (the fixture's state lists Construction only).
function homeStandIn(home: Home, options: Pick<StandInOptions, "lookAgain"> = {}) {
  const host = hostFor("claude", home.dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: PLAN.map((p) => p.unit),
    until: (d: Directive) => d.kind === "run-stage" && d.stage !== "build-and-test",
    ...options,
  });
  host.sessionStart("startup");
  return { host, person, agent };
}

// What came back from a team's push: the result its claim carries, by its person, with the Unit's two files.
function expectResult(home: PlanHome, p: Plan, pushed: Record<string, unknown>): void {
  expect(pushed).toMatchObject({ pushed: true, unit: p.unit, repos: p.repos.map((r) => r.repo) });
  const result = recordAt(home, p.unit)?.json.result as { by: string; repos: Array<{ repo: string; paths: Record<string, string> }> };
  expect(result.by).toBe(p.person);
  for (const repo of result.repos) expect(Object.keys(repo.paths).sort()).toEqual([`src/${p.unit}.ts`, `test/${p.unit}.test.ts`]);
}

const unitsMerged = (dir: string): string[] =>
  readAuditShardEvents(dir).filter((row) => row.event === "UNIT_MERGED").map((row) => /\*\*Unit\*\*: (\S+)/.exec(row.block)?.[1] ?? "").sort();

describe("one piece of work, a team on every tool", () => {
  test("each team takes, builds and pushes its Unit by the routes the live runs took; the repos merge their own way; the home records every Unit done and runs Build and Test", () => {
    const hosts: Record<string, string> = { "checkout-api": codeHost("checkout-api"), "checkout-web": codeHost("checkout-web"), billing: codeHost("billing") };
    const { home } = leadsProject(hosts, PLAN);
    const teams = new Map<string, Team>();
    const pushedBy = new Map<string, Record<string, unknown>>();

    // Discovery, on opencode: a bare /aidlc through the skill's probe is offered
    // search (a live run once got the lead's board there and released a team's
    // Unit). Dora builds it to the push question, then goes to run the tests herself.
    const dora = teamClone(home, hosts, plan("search"));
    teams.set("search", dora);
    const doraBuilt = takeAndBuild(dora, opencodeBareEntry(dora));
    expect(doraBuilt.took).toMatchObject({ taken: true, unit: "search", team: "discovery", space: "discovery" });

    // Finance, on Copilot CLI: the teammate's first line is words, read against
    // the Units to take and kept (a live run once got the pick of the lead's
    // work itself); asking what is here puts the offer.
    const frank = teamClone(home, hosts, plan("receipts"));
    teams.set("receipts", frank);
    const frankBuilt = takeAndBuild(frank, goOn(frank, frank.agent.personTypes("/aidlc Hi, I am on the finance team. What is ours to build?")));
    expect(frankBuilt.took).toMatchObject({ taken: true, unit: "receipts", team: "finance", space: "finance" });
    pushedBy.set("receipts", pick(frank, frankBuilt.end, "Push"));

    // Dora's next chat: her words at the push question get the push (a live run
    // once heard the work was finished, and the agent pushed by hand).
    dora.agent.host.newSession();
    const back = goOn(dora, dora.agent.personTypes("/aidlc where were we?"));
    expect(back.ask_type, JSON.stringify(back)).toBe("unit-push");
    pushedBy.set("search", pick(dora, back, "Push"));

    // The web team, on Codex, has no checkout of checkout-web yet: the take
    // offers to clone it where repos.json puts it (a live run once asked for an
    // address repos.json holds, then cloned it inside Code Generation), and no
    // file of the clone is named at a gate as changed by the build.
    const wendy = teamClone(home, hosts, plan("checkout-ui"), { without: ["checkout-web"] });
    teams.set("checkout-ui", wendy);
    wendy.person.say("/aidlc");
    const wendyOffer = wendy.agent.next();
    expect(wendyOffer.ask_type, JSON.stringify(wendyOffer)).toBe("unit-take");
    pick(wendy, wendyOffer, startChoice(wendyOffer, "checkout-ui").label);
    // The build's own next step asks to clone it, so the offer reaches her
    // whatever the agent did with the take's output.
    const cloneAsk = wendy.agent.next();
    expect(cloneAsk.ask_type, JSON.stringify(cloneAsk)).toBe("unit-clone");
    expect((cloneAsk.choices as Array<{ label: string }>).map((c) => c.label)).toEqual(["Clone checkout-web", "Not now"]);
    choose(wendy, String(cloneAsk.question), cloneAsk.choices as Array<{ label: string; command?: string }>, "Clone checkout-web");
    expect(existsSync(join(wendy.dir, "checkout-web", "README.md"))).toBe(true);
    const wendyEnd = wendy.agent.drive(wendy.agent.next());
    expect(wendyEnd.ask_type, JSON.stringify(wendyEnd)).toBe("unit-push");
    expect(JSON.stringify([wendy.agent.directives, wendy.agent.notices])).not.toMatch(/changed outside any unit's work[^"]*checkout-web\//);
    pushedBy.set("checkout-ui", pick(wendy, wendyEnd, "Push"));

    // Every other team with nothing to wait on takes, builds and pushes from a bare /aidlc.
    for (const p of FIRST.filter((p) => !teams.has(p.unit))) {
      const team = teamClone(home, hosts, p, { elsewhere: p.unit === "refunds" });
      teams.set(p.unit, team);
      const { took, pushed } = takeBuildPush(team);
      expect(took).toMatchObject({ taken: true, unit: p.unit, team: p.team, space: p.team });
      pushedBy.set(p.unit, pushed);
    }
    for (const p of FIRST) expectResult(home, p, pushedBy.get(p.unit)!);
    // The payments team's repos live outside its workspace, where its own
    // repos.local.json says; the branch is pushed from there.
    const payments = teams.get("refunds")!;
    expect(existsSync(join(payments.dir, "checkout-api"))).toBe(false);
    expect(git(hosts.billing, ["ls-tree", "-r", "--name-only", "refunds"]).split("\n")).toContain("src/refunds.ts");

    // The home sees what came back before anything merged, with no fetch by the lead.
    const lead = homeStandIn(home);
    lead.person.say("/aidlc");
    const board = lead.agent.next();
    expect(board.kind, JSON.stringify(board)).toBe("print");
    expect(String(board.narration)).toContain("- refunds, payments space: built by alice, checkout-api not merged yet, billing not merged yet (0 of 2 merged)");
    expect(String(board.narration)).toContain("- reporting: waiting for refunds");

    // Each repo merges its own way.
    for (const p of FIRST) for (const { repo, merge } of p.repos) mergeOnHost(hosts[repo], p.unit, merge);
    const seen = lead.agent.next();
    expect(unitsMerged(home.dir), JSON.stringify(seen)).toEqual(FIRST.map((p) => p.unit).sort());
    for (const p of FIRST) expect(planWordAt(home, p.unit), p.unit).toMatchObject({ done: true });
    expect(String(seen.narration)).toContain("- refunds, payments space: built by alice, done");

    // refunds is done, so reporting opens, and dana builds it on Cursor. The
    // lead's state as last pushed still has refunds under way, and the take
    // offer never says a Unit done on its claim is being built.
    const data = teamClone(home, hosts, plan("reporting"));
    teams.set("reporting", data);
    data.person.say("/aidlc");
    const dataOffer = data.agent.next();
    expect(String(dataOffer.question), JSON.stringify(dataOffer)).not.toContain("Being built");
    const dataBuilt = takeAndBuild(data, dataOffer);
    expectResult(home, plan("reporting"), pick(data, dataBuilt.end, "Push"));
    mergeOnHost(hosts.billing, "reporting", "rebase");

    // The lead asks where things stand before their next step: the merge the
    // board sees is said as not recorded yet (a live run once read it as merged
    // while nothing was recorded), and the look records nothing.
    const status = lead.agent.personTypes("/aidlc --status");
    const named = /`([^`]+)`/.exec(String(status.message ?? ""))?.[1];
    expect(named, JSON.stringify(status)).toBeString();
    const look = lead.agent.host.bash(named!);
    expect(look.status, look.stdout + look.stderr).toBe(0);
    expect(look.stdout).toMatch(/^- reporting, data space: built by dana, billing merged\b.*, not recorded yet: the next step here records it$/m);
    expect(unitsMerged(home.dir)).not.toContain("reporting");

    // Every Unit is in: the home records the last one, asks once to bring its
    // code checkouts up to date with the merges, runs Build and Test on the
    // lead's yes, and the work ends done.
    const asked = lead.agent.next();
    expect(unitsMerged(home.dir)).toEqual(PLAN.map((p) => p.unit).sort());
    expect(planWordAt(home, "reporting")).toMatchObject({ done: true });
    expect(String(asked.question), JSON.stringify(asked).slice(0, 600)).toStartWith("Every Unit is merged, and ");
    const caught = lead.agent.host.bash((asked.choices as Array<{ command: string }>)[0].command);
    expect(caught.status, caught.stdout + caught.stderr).toBe(0);
    const last = lead.agent.next();
    expect(last.kind, JSON.stringify(last)).toBe("run-stage");
    expect(last.stage).toBe("build-and-test");
    const end = lead.agent.drive(last);
    expect(end.stage, JSON.stringify(end)).not.toBe("build-and-test");
    expect(lead.agent.asked.some((a) => a.what === "approval" && a.stage === "build-and-test")).toBe(true);
    expect(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", "fixture-8000000000000001", "aidlc-state.md"), "utf-8"))
      .toMatch(/^- \[x\] build-and-test /m);
    // Every team built under its own approvals, never the home's.
    for (const team of teams.values()) expect(team.agent.asked.some((a) => a.what === "plan approval")).toBe(true);
  });
});

describe("the lead's project builds a Unit of its own while a team's Unit merges", () => {
  test("the lead's next step records the merge the team's repo made, though the lead's chat read the claims before the team took it", () => {
    const hosts: Record<string, string> = { "checkout-web": codeHost("checkout-web"), billing: codeHost("billing") };
    const team: Plan = { unit: "refund-button", team: "storefront", tool: "copilot", person: "sam", repos: [{ repo: "checkout-web", merge: "merge" }] };
    const here: Plan = { unit: "weekly-report", team: "here", tool: "claude", person: "lead", repos: [{ repo: "billing", merge: "squash" }] };
    // The lead asks to build weekly-report here; refund-button is open for any team.
    const { home } = leadsProject(hosts, [team, here], ["weekly-report"]);
    // The lead's chat starts on the Unit built here, reading the claims once.
    const lead = homeStandIn(home);
    lead.person.say("/aidlc");
    const first = lead.agent.next();
    expect(first, JSON.stringify(first).slice(0, 400)).toMatchObject({ kind: "run-stage", stage: "functional-design" });
    // Meanwhile the storefront team takes, builds and pushes its Unit, and its repo merges it by a merge commit.
    const sam = teamClone(home, hosts, team);
    const { pushed } = takeBuildPush(sam);
    expectResult(home, team, pushed);
    mergeOnHost(hosts["checkout-web"], "refund-button", "merge");
    // x2783-s9 16: the lead carries on in the same chat; the step went on to the
    // Unit built here and recorded nothing, while the board said it would.
    const step = goOn(lead, lead.agent.personTypes("/aidlc carry on"));
    expect(step, JSON.stringify(step).slice(0, 400)).toMatchObject({ kind: "run-stage", stage: "functional-design" });
    expect(unitsMerged(home.dir)).toEqual(["refund-button"]);
    expect(planWordAt(home, "refund-button")).toMatchObject({ done: true });
  });
});

describe("a team's pushed build, asked for the team's next Unit", () => {
  test("on Copilot CLI, in the same chat, once its first Unit is merged the team is offered the Unit that opened", () => {
    const hosts: Record<string, string> = { "checkout-api": codeHost("checkout-api") };
    const receipts = plan("receipts");
    const statements: Plan = { ...receipts, unit: "statements", dependsOn: "receipts" };
    const { home } = leadsProject(hosts, [receipts, statements]);
    const frank = teamClone(home, hosts, receipts);
    frank.person.say("/aidlc");
    const built = takeAndBuild(frank, frank.agent.next());
    expectResult(home, receipts, pick(frank, built.end, "Push"));
    mergeOnHost(hosts["checkout-api"], "receipts", "rebase");
    const lead = homeStandIn(home);
    lead.person.say("/aidlc");
    lead.agent.next();
    expect(planWordAt(home, "receipts")).toMatchObject({ done: true });
    // x2783-s9 14: in the chat of his pushed build he asks for more, and met the finished work's doors and new work.
    // His words are read against the plan's Units first; what is here is the Units question, with the Unit that opened.
    const more = frank.agent.personTypes("/aidlc Anything else for the finance team?");
    expect(String(more.message), JSON.stringify(more).slice(0, 800)).toContain("The Units offer says: ");
    const units = frank.agent.next("--units");
    expect(units.ask_type, JSON.stringify(units).slice(0, 800)).toBe("unit-take");
    expect(pick(frank, units, startChoice(units, "statements").label)).toMatchObject({ taken: true, unit: "statements", team: "finance" });
  });
});

// refunds and checkout-ui, each taken on Copilot CLI: alice works in the
// payments space, sam in the web space.
const TWO_TEAMS: Plan[] = [
  { unit: "refunds", team: "payments", tool: "copilot", person: "alice", repos: [{ repo: "checkout-api", merge: "squash" }] },
  { unit: "checkout-ui", team: "web", tool: "copilot", person: "sam", repos: [{ repo: "checkout-web", merge: "squash" }] },
];

describe("a teammate on Copilot CLI and the open Units", () => {
  test("asking to take a Unit someone took is told who has it, a take given back is open again, and the lead's board names assign --here", () => {
    const hosts: Record<string, string> = { "checkout-api": codeHost("checkout-api"), "checkout-web": codeHost("checkout-web") };
    const { home } = leadsProject(hosts, TWO_TEAMS);
    const alice = teamClone(home, hosts, TWO_TEAMS[0]);
    alice.person.say("/aidlc");
    const aliceOffer = alice.agent.next();
    expect(aliceOffer.ask_type, JSON.stringify(aliceOffer)).toBe("unit-take");
    expect(pick(alice, aliceOffer, startChoice(aliceOffer, "refunds").label)).toMatchObject({ taken: true, unit: "refunds", space: "payments" });
    const hers = { status: "claimed", owner: "payments", taken_by: "alice" };
    expect(recordAt(home, "refunds")?.json).toMatchObject(hers);
    const sam = teamClone(home, hosts, TWO_TEAMS[1]);
    // x2783-s9 5: his words name the Unit alice took. The offer says who builds
    // it, and the agent's take of it all the same is told who has it.
    const said = sam.agent.personTypes("/aidlc We are the web team. Can we take refunds instead?");
    expect(String(said.message), JSON.stringify(said).slice(0, 400)).toContain("alice is building refunds in the payments space.");
    expect(String(said.message)).not.toContain("Start refunds:");
    const offer = goOn(sam, said);
    expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
    expect(String(offer.question)).toContain("alice is building refunds in the payments space.");
    expect((offer.choices as Array<{ label: string }>).map((c) => c.label)).not.toContain("Start refunds");
    const mine = startChoice(offer, "checkout-ui");
    const asked = sam.agent.host.bash(mine.command.replace(/ take \S+/, " take refunds"));
    expect(asked.status, asked.stdout + asked.stderr).not.toBe(0);
    expect(asked.stdout + asked.stderr).toContain("refunds is already taken: alice builds it in the payments space.");
    expect(recordAt(home, "refunds")?.json).toMatchObject(hers);
    // x2783-s9 6: he takes checkout-ui, then asks to give it back: it is open
    // again for anyone, and he stays in his space.
    sam.person.pick(String(offer.question), [mine.label], mine.label);
    const took = sam.agent.host.bash(mine.command);
    expect(took.status, took.stdout + took.stderr).toBe(0);
    expect(recordAt(home, "checkout-ui")?.json).toMatchObject({ status: "claimed", owner: "web", taken_by: "sam" });
    sam.person.say("give it back, it is not ours to build after all");
    const back = sam.agent.host.bash(`bun ${sam.agent.host.dir}/tools/aidlc-unit.ts release checkout-ui`);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain("checkout-ui is given back. Written on its record in ");
    const released = recordAt(home, "checkout-ui")?.json;
    expect(released).toMatchObject({ status: "released" });
    expect(released?.taken_by, JSON.stringify(released)).toBeUndefined();
    expect(readFileSync(join(sam.dir, "aidlc", "active-space"), "utf-8").trim()).toBe("web");
    // The lead's board: refunds with alice, checkout-ui open, and the note
    // naming the command that builds an open Unit at the lead's project.
    const lead = homeStandIn(home, { lookAgain: false });
    lead.person.say("/aidlc");
    const board = lead.agent.next();
    expect(board.kind, JSON.stringify(board).slice(0, 400)).toBe("print");
    expect(String(board.narration)).toMatch(/- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice/);
    expect(String(board.narration)).toContain("- checkout-ui, open: waiting for someone to take it");
    expect(String(board.board_note)).toMatch(/`[^`]*\bassign --here <unit>[^`]*`/);
    // x2783-s9 4: how often the teams approve is put on the board until the
    // lead answers, and once answered it is not asked again.
    const offers = (board.offers ?? []) as Array<{ question: string; choices: Array<{ label: string; command?: string }> }>;
    const rhythm = offers.find((o) => o.question.startsWith("Whoever builds a Unit will approve it after every stage."));
    expect(rhythm?.choices.map((c) => c.label), JSON.stringify(offers)).toEqual(["Keep approvals after every stage", "Approve once at the end of each Unit"]);
    lead.person.pick(rhythm!.question, rhythm!.choices.map((c) => c.label), "Keep approvals after every stage");
    const kept = lead.agent.host.bash(rhythm!.choices[0].command!);
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    lead.agent.host.newSession();
    lead.person.say("/aidlc");
    const again = lead.agent.next();
    expect(again.kind, JSON.stringify(again).slice(0, 400)).toBe("print");
    expect(JSON.stringify(again.offers ?? [])).not.toContain("Whoever builds a Unit will approve it");
  });
});

// A teammate's own ask to bring main in over their ended, pushed build, once main has moved past it. The build ends as
// a real one does, by its own stages and its push, so its record has the work's finish row and the hook keeps the
// teammate's messages beside it, writing no turn: their word is their latest message with words kept since the
// finish, and with none kept, the chat's own turns as before. The push to their fork is asked for the same way.
describe("a teammate's own ask to bring main into their ended, pushed build", () => {
  const MERGE_MAIN = "bun --config=.claude/tools/aidlc-bunfig.toml --no-env-file .claude/tools/aidlc-unit.ts push --merge-main";
  const BROUGHT = { pushed: true, unit: "ledger", notice: "I brought the latest main into ledger in checkout-api and pushed it." };
  const NOT_ASKED = { pushed: false, unit: "ledger", notice: "No merge of the branch ledger merges into was offered or asked for, so nothing was merged or pushed." };
  // On Claude Code, pat takes ledger, builds it to its end and picks Push; main moves on the host after the push.
  const endedAndPushed = (): { pat: Team; mainMoves: (message: string) => void; after: Directive; home: Home } => {
    const hosts: Record<string, string> = { "checkout-api": codeHost("checkout-api"), "checkout-web": codeHost("checkout-web") };
    const { home } = leadsProject(hosts, [plan("ledger"), plan("checkout-ui")]);
    const pat = teamClone(home, hosts, plan("ledger"));
    pat.person.say("/aidlc");
    const { end } = takeAndBuild(pat, pat.agent.next(), "ledger");
    pick(pat, end, "Push");
    const after = pat.agent.drive(pat.agent.next());
    expect(after.ask_type, JSON.stringify(after).slice(0, 800)).toBe("unit-take");
    expect(readAuditShardEvents(pat.dir).filter((row) => row.event === "WORKFLOW_COMPLETED")).toHaveLength(1);
    const lead = cloneOf(hosts["checkout-api"], "lead-api");
    const mainMoves = (message: string): void => {
      git(lead, ["commit", "-q", "--allow-empty", "-m", message]);
      git(lead, ["push", "-q", "origin", "HEAD:main"]);
    };
    mainMoves("main moves on");
    return { pat, mainMoves, after, home };
  };
  const merges = (pat: Team): Record<string, unknown> => {
    const ran = pat.agent.host.bash(MERGE_MAIN);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    return JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  };
  // The message the latest merge's row names, and the words it keeps as theirs.
  const mergeRow = (pat: Team): Array<string | null> => {
    const row = readAuditShardEvents(pat.dir).findLast((entry) => entry.event === "QUESTION_ANSWERED" && auditBlockField(entry.block, "Question Type") === "unit-main-moved");
    return row === undefined ? [] : [auditBlockField(row.block, "Message Id"), auditBlockField(row.block, "Person Reply")];
  };
  // The id of the one message kept with `words`.
  const keptAs = (pat: Team, words: string): string => {
    const kept = listMessages(pat.dir).filter((message) => String(message.text) === words);
    expect(kept.map((message) => message.id), words).toHaveLength(1);
    return kept[0].id;
  };

  test("in a new chat, their ask: it goes, and its row names it", () => {
    const { pat } = endedAndPushed();
    pat.agent.host.newSession();
    pat.person.say("please bring main into my ledger branch");
    expect(merges(pat)).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([keptAs(pat, "please bring main into my ledger branch"), "please bring main into my ledger branch"]);
  });

  test("in a new chat, their ask and then a bare /aidlc before the agent runs it: it goes, and its row names the ask", () => {
    const { pat } = endedAndPushed();
    pat.agent.host.newSession();
    pat.person.say("please bring main into my ledger branch");
    pat.person.say("/aidlc");
    expect(merges(pat)).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([keptAs(pat, "please bring main into my ledger branch"), "please bring main into my ledger branch"]);
  });

  test("in the chat that pushed it, their ask: it goes, and its row names it, never their Push pick", () => {
    const { pat } = endedAndPushed();
    pat.person.say("please bring main into my ledger branch");
    expect(merges(pat)).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([keptAs(pat, "please bring main into my ledger branch"), "please bring main into my ledger branch"]);
  });

  test("with nothing typed: in the chat that pushed it the Push pick is their word and it goes; in a new chat the agent is refused as before", () => {
    const { pat, mainMoves } = endedAndPushed();
    const pushPick = readAuditShardEvents(pat.dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Open Question") === "unit-push");
    expect(merges(pat)).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([auditBlockField(pushPick!.block, "Message Id"), "Push"]);
    mainMoves("main moves on again");
    pat.agent.host.newSession();
    expect(merges(pat)).toEqual(NOT_ASKED);
  });

  // Each step over that build names AI-DLC's own command for bringing main in, and for the push to a fork where their
  // clone has a fork for it, so the agent runs it, not git of its own: the step for their words in a new chat and the
  // reading after it, the Units question a bare /aidlc puts, and in the chat that pushed it, the step after the push
  // and the end after that. Only the note for the agent carries them: the rest of the step is what it was.
  const WORDS = "please bring main into my ledger branch";
  const namedIn = (step: Directive, tail: string): string => {
    const { board_note, ...rest } = step;
    const command = [...String(board_note ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]).find((each) => each.endsWith(tail));
    expect(command, `${tail} in ${JSON.stringify(step).slice(0, 1500)}`).toBeString();
    expect(JSON.stringify(rest)).not.toContain(tail);
    return command!;
  };
  const ledgerRecord = (pat: Team): string => {
    const intents = join(pat.dir, "aidlc", "spaces", "platform", "intents");
    return join(intents, readdirSync(intents).find((name) => name.endsWith("-ledger"))!);
  };
  // The build's Status, and the engine's own marks of a turn-down heard and of the build opened again for it.
  const recordLeft = (record: string): { status: string | undefined; marks: string[] } => ({
    status: /^- \*\*Status\*\*: (.+)$/m.exec(readFileSync(join(record, "aidlc-state.md"), "utf-8"))?.[1],
    marks: existsSync(join(record, ".aidlc-engine"))
      ? readdirSync(join(record, ".aidlc-engine")).filter((name) => name.startsWith("unit-turned-down-")).sort()
      : [],
  });
  const runs = (pat: Team, command: string): Record<string, unknown> => {
    const ran = pat.agent.host.bash(command);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    return JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  };
  // Both in the unit tool script's spelling, the one every shipped allow list lets run as it is.
  const MERGE = "tools/aidlc-unit.ts push --merge-main";
  const FORK = "tools/aidlc-unit.ts push --to-fork";
  // The merge always; the push to a fork only with a fork remote in the clone of the record's repository.
  const names = (step: Directive, fork: boolean): void => {
    namedIn(step, MERGE);
    if (fork) namedIn(step, FORK);
    else expect(JSON.stringify(step)).not.toContain("push --to-fork");
  };
  const SENTENCE = (fork: boolean): RegExp => new RegExp("^When the person asks to bring in the branch ledger merges into, run " +
    "`[^`]+/aidlc-unit\\.ts push --merge-main`, which merges it in and pushes; " +
    `${fork ? "when they ask to push ledger to their fork, run `[^`]+/aidlc-unit\\.ts push --to-fork`; " : ""}` +
    "tell them in plain words what it reports\\.$");

  test("in a new chat, their ask in their own words: the step for it and the reading after it name the merge, and the command named brings main in", () => {
    const { pat } = endedAndPushed();
    pat.agent.host.newSession();
    pat.person.say(WORDS);
    const units = pat.agent.next("--entry");
    const request = /next --request (\S+)`/.exec(String(units.message ?? ""))?.[1];
    expect(request, JSON.stringify(units).slice(0, 800)).toBeString();
    const finished = pat.agent.next("--request", request!);
    for (const step of [units, finished]) {
      names(step, false);
      // What the command does, so an ask to rebase is not read as this one.
      expect(String(step.board_note)).toMatch(SENTENCE(false));
    }
    expect(runs(pat, namedIn(finished, MERGE))).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([keptAs(pat, WORDS), WORDS]);
  });

  test("a bare /aidlc in a new chat: the Units question names the merge, and their ask as the reply runs the command named", () => {
    const { pat } = endedAndPushed();
    pat.agent.host.newSession();
    pat.person.say("/aidlc");
    const question = pat.agent.next("--entry");
    expect(question.ask_type, JSON.stringify(question).slice(0, 600)).toBe("unit-take");
    names(question, false);
    const reply = "bring main into my ledger branch first";
    pat.person.say(reply);
    expect(runs(pat, namedIn(question, MERGE))).toEqual(BROUGHT);
    expect(mergeRow(pat)).toEqual([keptAs(pat, reply), reply]);
  });

  test("in the chat that pushed it: the step after the push and the end after that name the merge", () => {
    const { pat, after } = endedAndPushed();
    pat.person.say("/aidlc");
    const end = pat.agent.next("--entry");
    expect(end.kind, JSON.stringify(end).slice(0, 600)).toBe("done");
    for (const step of [after, end]) names(step, false);
    pat.person.say(WORDS);
    expect(runs(pat, namedIn(end, MERGE))).toEqual(BROUGHT);
  });

  test("their ask to push it to their fork, with a fork remote in their clone: the step names it, which run as named pushes the branch there", () => {
    const { pat } = endedAndPushed();
    const api = join(pat.dir, "checkout-api");
    const fork = join(tempDir("fork"), "checkout-api-fork.git");
    git(tempDir("fork-parent"), ["init", "-q", "--bare", fork]);
    git(api, ["remote", "add", "fork", fork]);
    pat.agent.host.newSession();
    pat.person.say("push my ledger branch to my fork");
    const step = pat.agent.next("--entry");
    names(step, true);
    expect(String(step.board_note)).toMatch(SENTENCE(true));
    expect(runs(pat, namedIn(step, FORK))).toEqual({
      pushed: true, unit: "ledger", notice: "Pushed branch ledger to fork in checkout-api. It starts from origin/main. Open a PR from it your usual way.",
    });
    expect(git(fork, ["rev-parse", "ledger"])).toBe(git(api, ["rev-parse", "ledger"]));
  });

  // The lead's turn-down reaches the clone in a step that looks at the Units and opens nothing (what is here, then
  // help): the build is not over now, so neither step carries the note, and the note's look at the turn-down writes
  // nothing, so the record stays as those steps leave it; the step that answers the turn-down opens the build again.
  test("the lead turns it down after the push: the steps that first see it carry no note and leave the record as they leave it", () => {
    const { pat, home } = endedAndPushed();
    git(home.dir, ["fetch", "-q", "origin"]);
    const down = run(UNIT, ["turned-down", "ledger", "--repo", "checkout-api", "--person-words", "the ledger needs its totals"], home.dir);
    expect(down.status, down.out).toBe(0);
    const record = ledgerRecord(pat);
    expect(recordLeft(record)).toEqual({ status: "Completed", marks: [] });
    const opened = (): string[] => recordLeft(record).marks.filter((mark) => mark.startsWith("unit-turned-down-reopened-"));
    pat.agent.host.newSession();
    for (const step of [pat.agent.next("--units"), pat.agent.next("help")]) {
      expect(JSON.stringify(step)).not.toContain("push --merge-main");
      expect(JSON.stringify(step)).not.toContain("push --to-fork");
      expect([recordLeft(record).status, opened()], JSON.stringify(step).slice(0, 400)).toEqual(["Completed", []]);
    }
    pat.person.say("/aidlc");
    const back = pat.agent.next("--entry");
    expect(back.ask_type, JSON.stringify(back).slice(0, 400)).toBe("unit-turned-down");
    expect([recordLeft(record).status, opened().length]).toEqual(["Running", 1]);
  });
});
