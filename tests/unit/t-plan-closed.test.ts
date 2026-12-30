// covers: subcommand:aidlc-orchestrate:next, function:unitTakeLook, function:planJsonOf, subcommand:aidlc-utility:intent,
// covers: function:planEndNow, function:archiveEndLines, subcommand:aidlc-unit:plan-change, subcommand:aidlc-unit:take
//
// The end of a shared plan, as a team's look meets it. A plan whose every Unit
// is done on it, or that says closed, offers none of its Units. A look nobody
// asked for, and one beside an offer, passes it by with nothing said; asked what
// they can take where the plans read offer nothing, the person hears one clause
// saying what each is, never that no plan was found. A Unit build of the
// person's own is still theirs to carry on. closed is read as the plan's own
// shape, so a value nobody's AI-DLC writes makes no plan.
//
// The lead's own steps write it: an archive or the finish closes the plan, an
// unarchive or a step back opens it again, said once; a write the plan's
// repository did not take, or one that waits on the lead's question about a
// change this computer did not write, goes at a later step in the workspace,
// whichever work its chat is on, and the answer is kept for the closed work;
// after Not now, or in an unattended run, the step says the change waits. A
// close another computer wrote is never undone by a state this one has not caught
// up with. The archive of such work goes through with teams' Units under way and
// names them; main's own team flow keeps its refusal. A team building a Unit
// hears once who closed the plan and when, one whose Unit is done on the plan
// hears nothing of who closed it, and a take of a closed plan's Unit goes ahead
// and says so first.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { planJsonOf } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import { builtHere, oneRepoTeams } from "../harness/own-repo-teams.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  ENV,
  finishBuild,
  git,
  HOME_RECORD,
  homeState,
  hook,
  makeHome,
  makePlanHome,
  mergeOnHost,
  next,
  personsChat,
  personsNext,
  planRefOf,
  planWordAt,
  refundsTaken,
  run,
  teamWorkspace,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

type HandPlan = { units: Array<{ name: string; word: Record<string, unknown> }>; [key: string]: unknown };

// The plan at its host changed by hand, as one commit on its tip in the lead's name, as anyone who can push
// there can write it.
function planOnHost(host: string, id8: string, what: string, edit: (plan: HandPlan) => void): void {
  const tip = git(host, ["rev-parse", planRefOf(id8)]);
  const plan = JSON.parse(git(host, ["show", `${tip}:plan.json`])) as HandPlan;
  edit(plan);
  git(host, ["update-ref", planRefOf(id8), planCommitOnHost(host, tip, plan, ["-p", tip], `aidlc plan fixture 9: ${what}`)]);
}

// Another work's plan in the same repository: the plan at `fromId8` as that work, `label`, with its own id.
function anotherPlanOnHost(host: string, fromId8: string, id8: string, label: string, edit: (plan: HandPlan) => void): void {
  const tip = git(host, ["rev-parse", planRefOf(fromId8)]);
  const plan = JSON.parse(git(host, ["show", `${tip}:plan.json`])) as HandPlan & { work: { id: string; label: string } };
  plan.work = { ...plan.work, id: `00000000-0000-4000-8000-0000${id8}`, label };
  edit(plan);
  git(host, ["update-ref", planRefOf(id8), planCommitOnHost(host, tip, plan, [], `aidlc plan ${label} 1: shared`)]);
}

function planCommitOnHost(host: string, from: string, plan: HandPlan, parents: string[], message: string): string {
  const env = { ...ENV, GIT_AUTHOR_NAME: "lead", GIT_AUTHOR_EMAIL: "lead@example.test", GIT_COMMITTER_NAME: "lead", GIT_COMMITTER_EMAIL: "lead@example.test" };
  const out = (args: string[], input?: string): string => spawnSync("git", args, { cwd: host, encoding: "utf-8", env, input }).stdout.trim();
  const blob = out(["hash-object", "-w", "--stdin"], `${JSON.stringify(plan, null, 2)}\n`);
  const entries = out(["ls-tree", from]).split("\n").map((line) => (line.endsWith("\tplan.json") ? `100644 blob ${blob}\tplan.json` : line));
  return out(["commit-tree", out(["mktree"], `${entries.join("\n")}\n`), ...parents, "-m", message]);
}

const CLOSED = (plan: HandPlan): void => {
  plan.closed = { at: "2026-11-17T03:00:00.000Z" };
};
const FINISHED = (plan: HandPlan): void => {
  for (const unit of plan.units) unit.word = { ...unit.word, done: true };
};

const labels = (step: Record<string, unknown>): string[] => ((step.choices ?? []) as Array<{ label: string }>).map((choice) => choice.label);
const later = { ...ENV, AIDLC_SESSION_OVERRIDE: "sam-later" };

describe("asked what they can take, where the plans read offer nothing", () => {
  test("a finished plan, every Unit done on it: the answer says so, never that no plan was found", () => {
    const home = makePlanHome();
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    planOnHost(home.hosts["checkout-api"], home.id8, "every Unit done", FINISHED);
    const step = next(sam, ENV, ["--units"]);
    expect(step.narration, JSON.stringify(step).slice(0, 800)).toBe("Nothing to take: every Unit of fixture is done.");
    expect(JSON.stringify(step)).not.toContain("Start ");
  });

  test("a closed plan: none of its Units is offered, and the answer is that it is closed", () => {
    const home = makePlanHome();
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    expect(labels(next(sam, ENV, ["--units"]))).toContain("Start checkout-ui");
    planOnHost(home.hosts["checkout-api"], home.id8, "closed", CLOSED);
    const step = next(sam, later, ["--units"]);
    expect(step.narration, JSON.stringify(step).slice(0, 800)).toBe("Nothing to take: the plan of fixture in checkout-api is closed.");
    expect(JSON.stringify(step)).not.toContain("Start ");
    expect(JSON.stringify(step)).not.toContain("The lead's plan for fixture is in checkout-api");
  });

  test("a closed plan at the address the person said: the same answer, never that nothing is shared there", () => {
    const home = makePlanHome();
    const plan = home.hosts["checkout-api"];
    const pay = teamWorkspace(home.hosts, "pay", ["billing"]);
    planOnHost(plan, home.id8, "closed", CLOSED);
    const step = next(pay, ENV, ["--lead-address", plan]);
    expect(step.narration, JSON.stringify(step).slice(0, 800)).toBe("Nothing to take: the plan of fixture in checkout-api is closed.");
    expect(JSON.stringify(step)).not.toContain("Start ");
  });

  test("two plans and three plans read, none offering anything: one answer, each plan in the order read", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    anotherPlanOnHost(host, home.id8, "000000b2", "orders", FINISHED);
    planOnHost(host, home.id8, "closed", CLOSED);
    expect(next(sam, ENV, ["--units"]).narration).toBe(
      "Nothing to take: the plan of fixture in checkout-api is closed; every Unit of orders is done.",
    );
    anotherPlanOnHost(host, home.id8, "000000c3", "returns", CLOSED);
    expect(next(sam, later, ["--units"]).narration).toBe(
      "Nothing to take: the plan of fixture in checkout-api is closed; every Unit of orders is done; the plan of returns in checkout-api is closed.",
    );
  });

  test("beside a plan that offers a Unit, a closed or finished one is passed by with nothing said", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    anotherPlanOnHost(host, home.id8, "000000b2", "orders", CLOSED);
    anotherPlanOnHost(host, home.id8, "000000c3", "returns", FINISHED);
    const step = next(sam, ENV, ["--units"]);
    const said = JSON.stringify(step);
    expect(labels(step), said.slice(0, 800)).toContain("Start checkout-ui");
    expect(said).not.toContain("Nothing to take");
    expect(String(step.question)).not.toContain("orders");
    expect(String(step.question)).not.toContain("returns");
  });

  test("two plans in one look: when a waiting Unit can start early is said in its own plan's sentence only", () => {
    const { hosts, home } = refundsTaken();
    const host = hosts["checkout-api"];
    expect(run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", host], cloneOf(home.remote, "wen")).status).toBe(0);
    anotherPlanOnHost(host, home.id8, "000000b2", "orders", () => {});
    const sam = teamWorkspace(hosts, "sam", ["checkout-api"]);
    const question = String(next(sam, ENV, ["--units"]).question);
    const own = "alice is building refunds in the payments space. wen is building checkout-ui. reporting can start early once refunds is pushed.";
    expect(question, question).toContain(own);
    expect(question.split("can start early once")).toHaveLength(2);
    // The one clause sits in fixture's own sentence, whichever plan is read first.
    const fixture = question.indexOf("The lead's plan for fixture is in");
    const orders = question.indexOf("The lead's plan for orders is in");
    const clause = question.indexOf("can start early once");
    expect(orders, question).toBeGreaterThan(-1);
    expect(clause).toBeGreaterThan(fixture);
    if (orders > fixture) expect(clause).toBeLessThan(orders);
  });

  test("a look nobody asked for says nothing of a closed or finished plan, and never asks for an address", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    const took = run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", host], sam);
    expect(took.status, took.out).toBe(0);
    planOnHost(host, home.id8, "closed", CLOSED);
    const step = next(sam, later);
    const said = JSON.stringify(step);
    expect(said, said.slice(0, 800)).not.toContain("Nothing to take");
    expect(said).not.toContain("is closed");
    expect(said).not.toContain("What is the address of the repository");
  });

  test("a build of the person's own of a closed plan's Unit is still offered to carry on, and nothing else of it", () => {
    const home = makePlanHome();
    const plan = home.hosts["checkout-api"];
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    const took = run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", plan], sam);
    expect(took.status, took.out).toBe(0);
    planOnHost(plan, home.id8, "closed", CLOSED);
    const step = next(sam, later, ["--units"]);
    const said = JSON.stringify(step);
    expect(labels(step), said.slice(0, 800)).toContain("Carry on checkout-ui");
    expect(said).not.toContain("Start refunds");
    expect(said).not.toContain("Start reporting");
    expect(said).not.toContain("plan for fixture is in checkout-api");
    expect(said).not.toContain("Nothing to take");
  });
});

describe("closed as plan.json holds it", () => {
  const plan = {
    format: 1, version: 2, work: { id: "4f2a91c0-0000-4000-8000-000000000000", label: "checkout-revamp", space: "default" },
    plan_repo: { name: "checkout-api", address: "https://git.example.test/checkout-api.git" },
    repos: [], units: [], skeleton: null, settings: {}, stages: {}, unit_stages: [], inputs: [],
  };
  const read = (extra: Record<string, unknown>) => planJsonOf(JSON.stringify({ ...plan, ...extra })).plan;

  test("its time, as an object, reads with the plan", () => {
    expect(read({ closed: { at: "2026-11-17T03:00:00.000Z" } })?.closed).toEqual({ at: "2026-11-17T03:00:00.000Z" });
    expect(read({})?.closed).toBeUndefined();
  });

  test("any other value makes no plan", () => {
    for (const closed of [true, "2026-11-17", { at: 7 }, { at: "two\nlines" }, {}, null]) {
      expect(read({ closed }), JSON.stringify(closed)).toBeNull();
    }
  });
});

// The lead's own steps write the end on the plan: an archive or the finish closes it, an unarchive or a step back
// opens it again, at that step or, where the plan's repository did not take it, at the next step in the workspace,
// whichever work its chat is on.
const ARCHIVE = (dir: string, env: NodeJS.ProcessEnv = ENV) => run(UTILITY, ["intent", "archive", HOME_RECORD], dir, env);
const UNARCHIVE = (dir: string, env: NodeJS.ProcessEnv = ENV) => run(UTILITY, ["intent", "unarchive", HOME_RECORD], dir, env);
const CLOSED_LINE = "Written on the plan: fixture is closed.";
const OPEN_AGAIN_LINE = "Written on the plan: fixture is open again.";
const planAt = (host: string, id8: string): Record<string, unknown> => JSON.parse(git(host, ["show", `${planRefOf(id8)}:plan.json`]));
const subject = (host: string, id8: string): string => git(host, ["log", "-1", "--format=%s", planRefOf(id8)]);
const said = (step: Record<string, unknown>): string[] => (step.change_notices ?? []) as string[];
const lines = (out: string): string[] => out.trim().split(/\r?\n/);

// The lead's work's Status set as the stage that finished it, or a step back, leaves it.
function statusOf(dir: string, status: "Completed" | "Running"): void {
  const path = join(dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
  writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Status\*\*: .*$/m, `- **Status**: ${status}`));
}

// The lead's own act on the work in `dir`, as the engine records it there: the
// finish, or a step back by a scope change that reopens it.
function finishes(dir: string): void {
  statusOf(dir, "Completed");
  appendAuditEntry("WORKFLOW_COMPLETED", { Stage: "build-and-test" }, dir, HOME_RECORD, "default");
}
function stepsBack(dir: string): void {
  statusOf(dir, "Running");
  appendAuditEntry("SCOPE_CHANGED", { Stage: "functional-design" }, dir, HOME_RECORD, "default");
}

// A host that takes no push of the plan, by a hook, until `takes` is run.
function refusePlans(host: string): { takes: () => void } {
  const hook = join(host, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/aidlc/plans/*) echo 'plans are closed today' >&2; exit 1;; esac; done\nexit 0\n");
  chmodSync(hook, 0o755);
  return { takes: () => unlinkSync(hook) };
}

// A second piece of work of the lead's in the same workspace, selected, and a chat on it.
function anotherWork(dir: string, session: string): NodeJS.ProcessEnv {
  const made = run(UTILITY, ["intent-create", "--scope", "feature", "--arguments", "a second piece of work", "--label", "another"], dir);
  expect(made.status, made.out).toBe(0);
  return personsChat(session);
}

// The chat's own records: its binding, the cursors, its person lines.
function chatRecords(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const sessions = join(dir, "aidlc", ".aidlc-engine", "sessions");
  for (const name of existsSync(sessions) ? readdirSync(sessions, { recursive: true }) as string[] : []) {
    if (statSync(join(sessions, name)).isFile()) files[`sessions/${name}`] = readFileSync(join(sessions, name), "utf-8");
  }
  files["active-space"] = readFileSync(join(dir, "aidlc", "active-space"), "utf-8");
  const cursor = join(dir, "aidlc", "spaces", "default", "intents", "active-intent");
  files["active-intent"] = existsSync(cursor) ? readFileSync(cursor, "utf-8") : "";
  return files;
}

describe("the plan's end, written at the lead's own steps", () => {
  test("an archive closes the plan, said after its own line; an unarchive opens it again; a later step says neither again", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(lines(archived.out)[0]).toMatch(/^`[^`]+` is archived\./);
    expect(lines(archived.out).at(-1)).toBe(CLOSED_LINE);
    expect(planAt(host, home.id8).closed).toMatchObject({ at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(subject(host, home.id8)).toMatch(/^aidlc plan fixture \d+: closed$/);
    const back = UNARCHIVE(home.dir);
    expect(back.status, back.out).toBe(0);
    expect(lines(back.out)[0]).toMatch(/^`[^`]+` is back in progress/);
    expect(lines(back.out).at(-1)).toBe(OPEN_AGAIN_LINE);
    expect(planAt(host, home.id8).closed).toBeUndefined();
    expect(subject(host, home.id8)).toMatch(/^aidlc plan fixture \d+: open again$/);
    expect(JSON.stringify(next(home.dir, later))).not.toContain("Written on the plan: fixture is");
  });

  test("the finish closes the plan at the next step, said once; a step back opens it again at the step after", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    finishes(home.dir);
    const step = next(home.dir, later);
    expect(said(step), JSON.stringify(step).slice(0, 800)).toContain(CLOSED_LINE);
    expect(planAt(host, home.id8).closed).toBeDefined();
    expect(JSON.stringify(next(home.dir, later))).not.toContain(CLOSED_LINE);
    stepsBack(home.dir);
    expect(said(next(home.dir, later))).toContain(OPEN_AGAIN_LINE);
    expect(planAt(host, home.id8).closed).toBeUndefined();
  });

  test("a close the plan's repository did not take: the archive says only its own line, and the next step on another work writes it, once", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const refused = refusePlans(host);
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(archived.out).not.toContain("Written on the plan");
    expect(planAt(host, home.id8).closed).toBeUndefined();
    refused.takes();
    const chat = anotherWork(home.dir, "lead-on-another");
    const step = personsNext(home.dir, chat, "lead-on-another");
    expect(said(step), JSON.stringify(step).slice(0, 800)).toContain(CLOSED_LINE);
    expect(planAt(host, home.id8).closed).toBeDefined();
    expect(JSON.stringify(personsNext(home.dir, chat, "lead-on-another"))).not.toContain(CLOSED_LINE);
  });

  test("a change this computer did not write: the close waits, the question is put once at a step on another work, and its answer is kept for the closed work", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    planOnHost(host, home.id8, "refunds signed off", (plan) => {
      plan.settings = { ...(plan.settings as Record<string, unknown>), note: "theirs" };
    });
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(archived.out).not.toContain("Written on the plan");
    const chat = anotherWork(home.dir, "lead-on-another");
    const ask = personsNext(home.dir, chat, "lead-on-another");
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 800)).toBe("lead-plan-change");
    expect(String(ask.question)).toStartWith("The plan of fixture in checkout-api has a change that was not made here: lead, ");
    expect(String(ask.question)).toEndWith(`, "refunds signed off". Keep that change?`);
    const keep = ((ask.choices ?? []) as Array<{ label: string; command: string }>).find((choice) => choice.label === "Keep it")!;
    const tip = /--tip ([0-9a-f]+)/.exec(keep.command)![1];
    expect(run(UNIT, ["plan-change", "keep", "--tip", tip], home.dir, chat).status).toBe(0);
    const marks = (record: string): string[] => {
      const engine = join(home.dir, "aidlc", "spaces", "default", "intents", record, ".aidlc-engine");
      return existsSync(engine) ? readdirSync(engine) : [];
    };
    expect(marks(HOME_RECORD)).toContain(`plan-here-${tip}.json`);
    const other = readdirSync(join(home.dir, "aidlc", "spaces", "default", "intents")).find((name) => name.startsWith("another-") || name.includes("-another"))!;
    expect(marks(other)).not.toContain(`plan-here-${tip}.json`);
    const after = personsNext(home.dir, chat, "lead-on-another");
    expect(said(after), JSON.stringify(after).slice(0, 800)).toContain(CLOSED_LINE);
    expect(planAt(host, home.id8)).toMatchObject({ settings: { note: "theirs" }, closed: expect.any(Object) });
  });

  test("a change this computer did not write when the work finishes: asked once, with Not now; after Not now, and in an unattended run, the step says it waits, never the question", () => {
    const WAITS = "The plan in checkout-api has a change that was not made here. Keep that change or take it out? Your own plan updates wait until you decide.";
    const finishedWithAChange = (): { home: ReturnType<typeof makePlanHome>; host: string } => {
      const home = makePlanHome();
      const host = home.hosts["checkout-api"];
      planOnHost(host, home.id8, "a note", (plan) => {
        plan.settings = { ...(plan.settings as Record<string, unknown>), note: "theirs" };
      });
      finishes(home.dir);
      // The finished work stands at its last stage, as the finish leaves it.
      const path = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: build-and-test"));
      return { home, host };
    };
    {
      const { home, host } = finishedWithAChange();
      const chat = personsChat("lead-finish");
      const ask = personsNext(home.dir, chat, "lead-finish");
      expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("lead-plan-change");
      expect(labels(ask)).toEqual(["Keep it", "Take it out", "Not now"]);
      expect(hook(home.dir, chat, { hook_event_name: "UserPromptSubmit", session_id: "lead-finish", prompt: "not now" }).status).toBe(0);
      const after = next(home.dir, chat);
      expect(after.ask_type, JSON.stringify(after).slice(0, 600)).not.toBe("lead-plan-change");
      expect(said(after), JSON.stringify(after).slice(0, 600)).toContain(WAITS);
      expect(JSON.stringify(next(home.dir, chat))).not.toContain(WAITS);
      expect(planAt(host, home.id8).closed).toBeUndefined();
    }
    {
      const { home } = finishedWithAChange();
      const step = next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-unattended", AIDLC_UNATTENDED: "1" });
      expect(step.ask_type, JSON.stringify(step).slice(0, 600)).not.toBe("lead-plan-change");
      expect(said(step), JSON.stringify(step).slice(0, 600)).toContain(WAITS);
    }
  });

  test("a close another computer of the lead's wrote is never taken off by one whose work still runs, asked about or kept, at any number of looks", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    expect(ARCHIVE(home.dir).status).toBe(0);
    expect(planAt(host, home.id8).closed).toBeDefined();
    const ask = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" });
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("lead-plan-change");
    next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" });
    expect(planAt(host, home.id8).closed).toBeDefined();
    const keep = ((ask.choices ?? []) as Array<{ label: string; command: string }>).find((choice) => choice.label === "Keep it")!;
    expect(run(UNIT, ["plan-change", "keep", "--tip", /--tip ([0-9a-f]+)/.exec(keep.command)![1]], other).status).toBe(0);
    for (const chat of ["other-3", "other-4", "other-5"]) {
      expect(JSON.stringify(next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: chat }))).not.toContain(OPEN_AGAIN_LINE);
    }
    expect(planAt(host, home.id8).closed).toBeDefined();
  });

  test("a computer with no record of the plan carries on from a close another wrote, and never takes it off", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    const engine = join(other, "aidlc", "spaces", "default", "intents", HOME_RECORD, ".aidlc-engine");
    for (const name of readdirSync(engine).filter((entry) => entry.startsWith("plan-"))) unlinkSync(join(engine, name));
    expect(ARCHIVE(home.dir).status).toBe(0);
    next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" });
    const after = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" });
    expect(JSON.stringify(after)).not.toContain(OPEN_AGAIN_LINE);
    expect(planAt(host, home.id8).closed).toBeDefined();
  });

  test("a word the first computer wrote on top before the second kept it: the second computer's own act still writes", () => {
    const keepAt = (step: Record<string, unknown>, dir: string): void => {
      expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBe("lead-plan-change");
      const choice = ((step.choices ?? []) as Array<{ label: string; command: string }>).find((entry) => entry.label.startsWith("Keep"))!;
      expect(run(UNIT, ["plan-change", "keep", "--tip", /--tip ([0-9a-f]+)/.exec(choice.command)![1]], dir).status).toBe(0);
    };
    // A close with the lead's word on top of it, kept on the second computer, then a step back there.
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    finishes(home.dir);
    next(home.dir, later);
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    expect(planAt(host, home.id8)).toMatchObject({ closed: expect.any(Object) });
    statusOf(other, "Completed");
    keepAt(next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" }), other);
    stepsBack(other);
    expect(said(next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" }))).toContain(OPEN_AGAIN_LINE);
    expect(planAt(host, home.id8).closed).toBeUndefined();
    // An open-again with the lead's word on top of it, kept on the second computer, then the finish there.
    const again = makePlanHome();
    const second = `${again.dir}-other`;
    cpSync(again.dir, second, { recursive: true });
    expect(ARCHIVE(again.dir).status).toBe(0);
    expect(UNARCHIVE(again.dir).status).toBe(0);
    expect(run(UNIT, ["lead-sign-off", "on"], again.dir).status).toBe(0);
    keepAt(next(second, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" }), second);
    finishes(second);
    expect(said(next(second, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" }))).toContain(CLOSED_LINE);
    expect(planAt(again.hosts["checkout-api"], again.id8).closed).toBeDefined();
  });

  test("an open-again another computer wrote is never closed again by a state that still says archived", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    expect(ARCHIVE(home.dir).status).toBe(0);
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    expect(UNARCHIVE(home.dir).status).toBe(0);
    expect(planAt(host, home.id8).closed).toBeUndefined();
    next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" });
    const after = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" });
    expect(JSON.stringify(after)).not.toContain(CLOSED_LINE);
    expect(planAt(host, home.id8).closed).toBeUndefined();
  });

  test("a second computer that kept the close opens the plan again at its own step back there, said once; the first, keeping that, writes nothing", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    finishes(home.dir);
    next(home.dir, later);
    expect(planAt(host, home.id8).closed).toBeDefined();
    // The finished state reaches the second computer (as a pull brings it), with no act of its own there.
    statusOf(other, "Completed");
    const ask = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" });
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("lead-plan-change");
    const keep = (step: Record<string, unknown>, dir: string): void => {
      const choice = ((step.choices ?? []) as Array<{ label: string; command: string }>).find((entry) => entry.label === "Keep it")!;
      expect(run(UNIT, ["plan-change", "keep", "--tip", /--tip ([0-9a-f]+)/.exec(choice.command)![1]], dir).status).toBe(0);
    };
    keep(ask, other);
    expect(planAt(host, home.id8).closed).toBeDefined();
    stepsBack(other);
    const back = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" });
    expect(said(back), JSON.stringify(back).slice(0, 600)).toContain(OPEN_AGAIN_LINE);
    expect(planAt(host, home.id8).closed).toBeUndefined();
    expect(JSON.stringify(next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-3" }))).not.toContain(OPEN_AGAIN_LINE);
    // The first computer, its work still finished: asked about that change at its look, kept, and nothing written.
    const first = next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-after" });
    if (first.ask_type === "lead-plan-change") keep(first, home.dir);
    next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-after-2" });
    expect(planAt(host, home.id8).closed).toBeUndefined();
  });

  test("a second computer that kept an open-again closes the plan when the work finishes there", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    const other = `${home.dir}-other`;
    cpSync(home.dir, other, { recursive: true });
    expect(ARCHIVE(home.dir).status).toBe(0);
    expect(UNARCHIVE(home.dir).status).toBe(0);
    const ask = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-1" });
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("lead-plan-change");
    const choice = ((ask.choices ?? []) as Array<{ label: string; command: string }>).find((entry) => entry.label.startsWith("Keep"))!;
    expect(run(UNIT, ["plan-change", "keep", "--tip", /--tip ([0-9a-f]+)/.exec(choice.command)![1]], other).status).toBe(0);
    finishes(other);
    const done = next(other, { ...ENV, AIDLC_SESSION_OVERRIDE: "other-2" });
    expect(said(done), JSON.stringify(done).slice(0, 600)).toContain(CLOSED_LINE);
    expect(planAt(host, home.id8).closed).toBeDefined();
  });

  test("nothing of the chat changes under the end write, nor where the write throws inside it", () => {
    const home = makePlanHome();
    const chat = anotherWork(home.dir, "lead-on-another");
    personsNext(home.dir, chat, "lead-on-another");
    const before = chatRecords(home.dir);
    expect(ARCHIVE(home.dir, chat).status).toBe(0);
    expect(chatRecords(home.dir)).toEqual(before);
    // The write throws inside its scope (the Unit plan does not read): the chat is still as it was.
    const back = UNARCHIVE(home.dir, chat);
    expect(back.status, back.out).toBe(0);
    const dependencies = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "inception", "units-generation", "unit-of-work-dependency.md");
    writeFileSync(dependencies, "not a plan\n");
    const settled = chatRecords(home.dir);
    const again = ARCHIVE(home.dir, chat);
    expect(again.status, again.out).toBe(0);
    expect(chatRecords(home.dir)).toEqual(settled);
  });
});

describe("deleting the lead's work once it is set aside", () => {
  test("a plan the archive could not mark closed is asked about first, and the result says it is still open", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    refusePlans(host);
    expect(ARCHIVE(home.dir).status).toBe(0);
    expect(planAt(host, home.id8).closed).toBeUndefined();
    const asked = run(UTILITY, ["intent", "delete", HOME_RECORD], home.dir);
    expect(asked.status, asked.out).not.toBe(0);
    expect(asked.out).toContain("could not be marked closed just now");
    const deleted = run(UTILITY, ["intent", "delete", HOME_RECORD, "--yes"], home.dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.out).toContain("could not be marked closed (");
    expect(deleted.out).not.toContain("The team's plan keeps it, marked closed");
  });

  test("a yes to the plan question goes through when the host's refusal words differ on each try", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    // Like a connection that names how long it waited: other words every time.
    const hook = join(host, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\nn=$(cat tries 2>/dev/null || echo 0); n=$((n+1)); echo $n > tries\n" +
      "while read old new ref; do case \"$ref\" in refs/aidlc/plans/*) echo \"plans are closed after try $n\" >&2; exit 1;; esac; done\nexit 0\n");
    chmodSync(hook, 0o755);
    expect(ARCHIVE(home.dir).status).toBe(0);
    const look = run(UTILITY, ["intent", "delete", HOME_RECORD, "--dry-run"], home.dir);
    expect(look.status, look.out).toBe(0);
    const shown = String(JSON.parse(look.out.trim().split("\n").at(-1) ?? "{}").shown);
    expect(shown).toContain("R5");
    const deleted = run(UTILITY, ["intent", "delete", HOME_RECORD, "--expect-shown", shown], home.dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.out).not.toContain("changed since you were asked");
    expect(deleted.out).toContain("could not be marked closed (");
  });

  test("a plan the archive marked closed asks nothing of the plan, and the result says it keeps the work, marked closed", () => {
    const home = makePlanHome();
    const host = home.hosts["checkout-api"];
    expect(ARCHIVE(home.dir).status).toBe(0);
    expect(planAt(host, home.id8).closed).toBeDefined();
    const deleted = run(UTILITY, ["intent", "delete", HOME_RECORD, "--yes"], home.dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.out).toContain("The team's plan keeps it, marked closed");
    expect(deleted.out).not.toContain("could not be marked closed");
  });
});

describe("the archive while teams have Units under way", () => {
  const NO_NOTICE = "AI-DLC sends no notice of the close.";
  test("it goes through, the plan says closed, and one line names each Unit and who has it", () => {
    const { home } = refundsTaken();
    next(home.dir, later);
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(lines(archived.out).slice(-2)).toEqual([CLOSED_LINE,
      `As this computer last read them, these Units were under way: refunds, taken by alice in the payments space. ${NO_NOTICE}`]);
    expect(planAt(home.hosts["checkout-api"], home.id8).closed).toBeDefined();
  });

  test("the lead's own build is named as theirs; where it is the only one, nothing is said of it", () => {
    const { home, hosts } = refundsTaken();
    expect(run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", hosts["checkout-api"]], home.dir).status).toBe(0);
    next(home.dir, later);
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(lines(archived.out).at(-1)).toBe("As this computer last read them, these Units were under way: refunds, taken by alice in the payments space; " +
      `checkout-ui, your own build here. ${NO_NOTICE}`);
    const alone = makePlanHome();
    expect(run(UNIT, ["take", "checkout-ui", "--plan", alone.id8, "--from", alone.hosts["checkout-api"]], alone.dir).status).toBe(0);
    const quiet = ARCHIVE(alone.dir);
    expect(quiet.status, quiet.out).toBe(0);
    expect(lines(quiet.out).at(-1)).toBe(CLOSED_LINE);
  });

  test("where the close did not go, the line says the plan does not say closed yet, in git's words or for the question", () => {
    const { home } = refundsTaken();
    next(home.dir, later);
    refusePlans(home.hosts["checkout-api"]);
    const archived = ARCHIVE(home.dir);
    expect(archived.status, archived.out).toBe(0);
    expect(lines(archived.out).at(-1)).toMatch(new RegExp("^As this computer last read them, these Units were under way: refunds, taken by alice in the payments " +
      "space\\. The plan does not say closed yet \\(.*plans are closed today.*\\): the next step in this workspace tries again\\.$"));
    const asked = refundsTaken();
    next(asked.home.dir, later);
    planOnHost(asked.hosts["checkout-api"], asked.home.id8, "a note", (plan) => {
      plan.settings = { ...(plan.settings as Record<string, unknown>), note: "theirs" };
    });
    const waits = ARCHIVE(asked.home.dir);
    expect(lines(waits.out).at(-1)).toEndWith("The plan does not say closed yet: it has a change that was not made here, and your own plan " +
      "updates wait until you decide. The next step in this workspace tries again.");
  });

  test("records that could not be read: from this computer's earlier read where it has one, else said in git's words", () => {
    const { home } = refundsTaken();
    next(home.dir, later);
    const dependencies = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "inception", "units-generation", "unit-of-work-dependency.md");
    writeFileSync(dependencies, "not a plan\n");
    const read = ARCHIVE(home.dir);
    expect(read.status, read.out).toBe(0);
    expect(lines(read.out).at(-1)).toStartWith("As this computer last read them, these Units were under way: refunds, taken by alice in the payments space. " +
      "The plan does not say closed yet (");
    const never = makePlanHome();
    writeFileSync(join(never.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "inception", "units-generation", "unit-of-work-dependency.md"), "not a plan\n");
    const unread = ARCHIVE(never.dir);
    expect(unread.status, unread.out).toBe(0);
    expect(lines(unread.out).at(-1)).toMatch(/^Who has this work's Units could not be read here \(.+\), so one may be under way\. The plan does not say closed yet \(.+\): the next step in this workspace tries again\.$/);
  });

  test("main's own team flow keeps its refusal word for word", () => {
    const home = makeHome({ repos: {}, state: homeState(["- **Unit Ownership**: team"]) });
    const bob = cloneOf(home.remote, "bob");
    const claimed = run(UNIT, ["claim", "refunds", "--team", "payments"], bob);
    expect(claimed.status, claimed.out).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const archived = ARCHIVE(home.dir);
    expect(archived.status).not.toBe(0);
    expect(String(archived.json?.error ?? archived.out)).toBe(
      `Intent "${HOME_RECORD}" still has claimed team Unit(s) (refunds). Release or land them before archiving.`);
  });
});

describe("a team whose Unit is under way when the plan closes", () => {
  test("its next step hears once who closed it and when, and its build is still there", () => {
    const { home, alice, record } = refundsTaken();
    expect(ARCHIVE(home.dir).status).toBe(0);
    const step = next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-later" });
    const line = said(step).find((entry) => entry.startsWith("The plan of fixture in checkout-api was closed by lead, "));
    expect(line, JSON.stringify(step).slice(0, 900)).toMatch(/^The plan of fixture in checkout-api was closed by lead, \d{1,2} [A-Z][a-z]{2}\. Your build of refunds is still here: carry it on, or tell me and I will hand it back\.$/);
    expect(existsSync(join(record, "aidlc-state.md"))).toBe(true);
    expect(JSON.stringify(next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-next-chat" }))).not.toContain("was closed by");
  });

  test("a team whose Unit is merged and done on the plan hears nothing of who closed it, at its next step or in a later chat", () => {
    const { hosts, home, alice, record } = refundsTaken();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(ARCHIVE(home.dir).status).toBe(0);
    for (const session of ["alice-later", "alice-next-chat"]) {
      const step = JSON.stringify(next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: session }));
      expect(step, `${session}: ${step.slice(0, 900)}`).not.toContain("was closed by");
      expect(step, session).not.toContain("carry it on");
    }
  });

  test("a Unit pushed and not merged when the plan closes still hears it", () => {
    const { home, alice, record } = refundsTaken();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(ARCHIVE(home.dir).status).toBe(0);
    const step = next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-later" });
    const line = said(step).find((entry) => entry.startsWith("The plan of fixture in checkout-api was closed by lead, "));
    expect(line, JSON.stringify(step).slice(0, 900)).toEndWith("Your build of refunds is still here: carry it on, or tell me and I will hand it back.");
    expect(JSON.stringify(next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-next-chat" }))).not.toContain("was closed by");
  });

  test("a take of a closed plan's Unit goes ahead, says the close first, and the build does not hear it again", () => {
    const home = makePlanHome();
    expect(ARCHIVE(home.dir).status).toBe(0);
    const sam = teamWorkspace(home.hosts, "sam", ["checkout-api"]);
    const took = run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", home.hosts["checkout-api"]], sam);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice ?? took.out)).toMatch(/^The plan of fixture in checkout-api was closed by lead, \d{1,2} [A-Z][a-z]{2}, so its Units are no longer offered\. checkout-ui is yours\./);
    expect(JSON.stringify(next(sam, later))).not.toContain("was closed by");
  });
});

// A teammate whose Unit is merged once the lead has closed the plan: their ask what they can take comes to the
// engine as their own words over their finished build, whichever command each skill runs first, and is answered with
// the closed plan's line and their merge; their /aidlc at the end of the build says that line each time, and their
// merge once in each chat. Before the close the ask gets the open plan's Units; a next plan the lead shares in the
// same repository is offered, never passed by as nothing to take; a build not merged hears the closed plan's line
// when its person asks, never its merge, and neither line at the end of the build.
describe("a teammate whose Unit is merged, once the plan is closed", () => {
  const TWO = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n```\n";
  const MERGED = "Your refunds is merged.";
  const chatOf = (session: string): NodeJS.ProcessEnv => ({ ...ENV, AIDLC_SESSION_OVERRIDE: session });
  // The person types a line in their chat: its prompt hook records it, each in a second of its own, as the store
  // keeps whole seconds.
  const says = (dir: string, session: string, prompt: string): void => {
    Bun.sleepSync(1000 - (Date.now() % 1000) + 20);
    expect(hook(dir, chatOf(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt }).status).toBe(0);
  };
  const notices = (step: Record<string, unknown>): string[] => (step.change_notices ?? []) as string[];
  // On the workspace's own repository: sam takes refunds in space web, builds and pushes it, the host merges it and
  // the lead's next step writes it done; the lead takes checkout-ui at the lead's project; sam is back on main with
  // the merge. With `merged` false the host merges nothing and sam stays on the branch the push left them on.
  function mergedTeammate(merged = true): { home: ReturnType<typeof makeHome>; sam: string; repo: string; id8: string } {
    const home = oneRepoTeams(TWO);
    // Read before the lead's take selects the lead's own build of checkout-ui.
    const id8 = fixtureIntentId8(home.dir);
    const sam = cloneOf(home.remote, "sam");
    finishBuild(builtHere(sam, "refunds", "refunds.ts", "web"));
    const pushed = run(UNIT, ["push"], sam);
    expect(pushed.status, pushed.out).toBe(0);
    if (merged) mergeOnHost(home.remote, git(sam, ["branch", "--show-current"]), "merge");
    next(home.dir);
    const took = run(UNIT, ["take", "checkout-ui", "--plan", id8, "--from", home.remote], home.dir);
    expect(took.status, took.out).toBe(0);
    if (merged) {
      git(sam, ["switch", "-q", "main"]);
      git(sam, ["pull", "-q", "--no-rebase", "origin", "main"]);
    }
    const plan = JSON.parse(git(home.remote, ["show", `${planRefOf(id8)}:plan.json`])) as
      { plan_repo: { name: string }; units: Array<{ name: string; word: { done?: boolean } }> };
    expect(plan.units.find((unit) => unit.name === "refunds")?.word.done).toBe(merged ? true : undefined);
    return { home, sam, repo: plan.plan_repo.name, id8 };
  }
  // The lead's work finishes, and the lead's next step closes the plan.
  function closed(home: ReturnType<typeof makeHome>, id8: string): void {
    finishes(home.dir);
    next(home.dir);
    const plan = JSON.parse(git(home.remote, ["show", `${planRefOf(id8)}:plan.json`])) as { closed?: unknown };
    expect(plan.closed).toBeDefined();
  }

  test("asked what they can take, as each skill's first command runs it, they hear their Unit is merged and that nothing is left to take, in the build's chat and in a new one, and a next plan in the same repository is offered", () => {
    const { home, sam, repo, id8 } = mergedTeammate();
    const ask = "/aidlc Which Units can I take?";
    const reading = (step: Record<string, unknown>): string => String(step.message ?? "");
    closed(home, id8);
    const nothing = `Nothing to take: the plan of fixture in ${repo} is closed.`;
    // A status look in the chat is the first look since the merge, and keeps the merged line; then the ask there, as
    // `next --entry --units`: their line on record is read as their words. The kept line and the ask's are one line on
    // the step.
    says(sam, "sam-chat", "/aidlc --status");
    expect(run(UTILITY, ["status"], sam, chatOf("sam-chat")).out).toContain("refunds (merged)");
    says(sam, "sam-chat", ask);
    const asked = next(sam, chatOf("sam-chat"), ["--entry", "--units"]);
    expect(reading(asked), JSON.stringify(asked).slice(0, 900)).toContain(`The Units offer says: ${nothing} `);
    expect(reading(asked)).toContain(" next --units` with nothing after it.");
    expect(notices(asked).filter((line) => line === MERGED)).toHaveLength(1);
    // The command the reading names for an ask of what is here says the line.
    expect(next(sam, chatOf("sam-chat"), ["--units"]).narration).toBe(nothing);
    // An agent that passes their words on the command; the merge is not said twice in a chat.
    says(sam, "sam-chat", "Which Units can I take?");
    const onCommand = next(sam, chatOf("sam-chat"), ["Which Units can I take?"]);
    expect(reading(onCommand), JSON.stringify(onCommand).slice(0, 900)).toContain(`The Units offer says: ${nothing} `);
    expect(notices(onCommand)).not.toContain(MERGED);
    // The ask as `next --entry` alone, here in a new chat.
    says(sam, "sam-new", ask);
    const fresh = next(sam, chatOf("sam-new"), ["--entry"]);
    expect(reading(fresh), JSON.stringify(fresh).slice(0, 900)).toContain(`The Units offer says: ${nothing} `);
    expect(notices(fresh)).toContain(MERGED);
    // The lead shares the plan of a next piece of work in the same repository: its Units are offered, at the ask and
    // at the end of the build, never passed by as nothing to take.
    anotherPlanOnHost(home.remote, id8, "000000b2", "next-work", (plan) => {
      delete plan.closed;
      for (const unit of plan.units) unit.word = {};
    });
    says(sam, "sam-next", ask);
    const offered = next(sam, chatOf("sam-next"), ["--entry", "--units"]);
    expect(reading(offered), JSON.stringify(offered).slice(0, 900)).toContain("The Units offer says: The lead's plan for next-work is in ");
    expect(JSON.stringify(offered)).not.toContain("Nothing to take");
    // Someone else takes one of its Units on the host; the same ask again in that chat says so, read as it is now.
    const wen = cloneOf(home.remote, "wen");
    const took = run(UNIT, ["take", "refunds", "--plan", "000000b2", "--from", home.remote], wen);
    expect(took.status, took.out).toBe(0);
    says(sam, "sam-next", ask);
    const again = next(sam, chatOf("sam-next"), ["--entry", "--units"]);
    expect(reading(again), JSON.stringify(again).slice(0, 900)).toContain("wen is building refunds");
    expect(reading(again)).not.toContain("Start refunds");
    says(sam, "sam-next", "/aidlc");
    const after = next(sam, chatOf("sam-next"), ["--entry"]);
    expect([after.kind, after.narration], JSON.stringify(after).slice(0, 900)).toEqual(["done", "Your work is finished and written up."]);
  });

  test("/aidlc at the end of their build says their Unit is merged once in each chat and that nothing is left to take, after a status look or none", () => {
    const { home, sam, repo, id8 } = mergedTeammate();
    // No look of sam's ran since the merge: the status look below is the first, and keeps the merged line.
    closed(home, id8);
    const end = `Your work is finished and written up. Nothing to take: the plan of fixture in ${repo} is closed.`;
    // A status look first, then /aidlc, in one chat (the kept line and the end's are one line); then /aidlc again.
    says(sam, "sam-chat", "/aidlc --status");
    expect(run(UTILITY, ["status"], sam, chatOf("sam-chat")).out).toContain("refunds (merged)");
    says(sam, "sam-chat", "/aidlc");
    const first = next(sam, chatOf("sam-chat"), ["--entry"]);
    expect([first.kind, first.narration], JSON.stringify(first).slice(0, 900)).toEqual(["done", end]);
    expect(notices(first).filter((line) => line === MERGED)).toHaveLength(1);
    says(sam, "sam-chat", "/aidlc");
    const again = next(sam, chatOf("sam-chat"), ["--entry"]);
    expect([again.kind, again.narration]).toEqual(["done", end]);
    expect(notices(again)).not.toContain(MERGED);
    // A new chat, nothing asked first.
    says(sam, "sam-new", "/aidlc");
    const fresh = next(sam, chatOf("sam-new"), ["--entry"]);
    expect([fresh.kind, fresh.narration], JSON.stringify(fresh).slice(0, 900)).toEqual(["done", end]);
    expect(notices(fresh)).toContain(MERGED);
  });

  test("where every Unit of the plan is done before the lead closes it, the end of the build says so, and their Unit is merged", () => {
    const { home, sam, id8 } = mergedTeammate();
    planOnHost(home.remote, id8, "every Unit done", FINISHED);
    says(sam, "sam-done", "/aidlc");
    const end = next(sam, chatOf("sam-done"), ["--entry"]);
    expect([end.kind, end.narration], JSON.stringify(end).slice(0, 900))
      .toEqual(["done", "Your work is finished and written up. Nothing to take: every Unit of fixture is done."]);
    expect(notices(end)).toContain(MERGED);
  });

  test("a teammate whose own Unit is pushed and not merged when the plan closes hears neither that it is merged nor, at the end of their build, that nothing is left to take", () => {
    const { home, sam, repo, id8 } = mergedTeammate(false);
    // Before the close: the ask gets the open plan's sentences, and nothing of an end.
    says(sam, "sam-open", "/aidlc Which Units can I take?");
    const open = next(sam, chatOf("sam-open"), ["--entry", "--units"]);
    expect(String(open.message), JSON.stringify(open).slice(0, 900)).toContain("The Units offer says: The lead's plan for fixture is in ");
    expect(JSON.stringify(open)).not.toContain("Nothing to take");
    closed(home, id8);
    says(sam, "sam-chat", "/aidlc");
    const end = next(sam, chatOf("sam-chat"), ["--entry"]);
    expect(JSON.stringify(end), JSON.stringify(end).slice(0, 900)).not.toContain("Nothing to take");
    expect(JSON.stringify(end)).not.toContain(MERGED);
    says(sam, "sam-chat", "/aidlc Which Units can I take?");
    const asked = next(sam, chatOf("sam-chat"), ["--entry", "--units"]);
    expect(String(asked.message), JSON.stringify(asked).slice(0, 900)).toContain(`The Units offer says: Nothing to take: the plan of fixture in ${repo} is closed. `);
    expect(notices(asked)).not.toContain(MERGED);
  });
});
