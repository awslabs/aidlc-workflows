// covers: harness-instrument:team-step-look-again
//
// The team step helpers' one more look (tests/harness/look-again.ts). Which lines say that a step's look at the
// team's repositories did not come back, under the cause rule: a line that gives no reason, or the time limit as its
// reason, counts; git's own words are a repository that answered with an error, and the step stays as it is. The one
// more step after the person's /aidlc, in a later second of the clock than the step that missed, never two; the first
// step's once-said lines carried onto it, never its offers; the steps the white list takes as they are, a question
// taken as it is but for the four kinds the engine asks again at the next step, an unattended run taken as it is, and
// the one line of the test's output a look once more leaves. Then the
// wiring into team-build's `next` and `personsNext` and the stand-in's `next`, with the one-argument opt-out, on
// engines and hosts of the case's own; the engine's own sentences, printed for real, so a reworded one fails here
// instead of no longer matching there; and, on the lead's board, what the look once more is for: the teammate's news
// it brings once the repository answers, and a second miss failing the case.

import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANGE_NOTICES_NOTE } from "../../dist/claude/.claude/tools/aidlc-directive.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";
import {
  countedMiss,
  LOOKED_AGAIN,
  lookedAgain,
  looksAgainIn,
  looksAgainOn,
  missedLook,
  missedLookShape,
  questionTakenAsItIs,
  reasonCounts,
  type Step,
  type Taken,
  TIMED_OUT,
} from "../harness/look-again.ts";
import { AgentStandIn, type Directive, type PersonScript, type RunResult, ScopeHost } from "../harness/scope-run.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  ENV,
  fetchRecords,
  git,
  makePlanHome,
  makePlanHomeWithRemote,
  next,
  ORCH,
  personsChat,
  personsNext,
  refundsTakenInClone,
  run,
  teamWorkspace,
  tempDir,
  UNIT,
} from "../harness/team-build.ts";
import { cleanupTempDirs, makeSeed as teamWalkSeed } from "../harness/team-unit-merge.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const projects: string[] = [];
afterEach(() => {
  cleanupTeamBuild();
  cleanupTempDirs();
  while (projects.length > 0) cleanupTestProject(projects.pop()!);
});

const noticesOf = (step: Step): string[] => ((step.change_notices ?? []) as string[]);

// The engine's sentences, as it says them; the ones that give a reason, with the reason given.
const BOARD = "checkout-api could not be reached just now, so the board may be behind: it shows what I last read from it.";
const SHARED = "The shared repository did not answer just now, so this shows the Units as this clone last saw them.";
const GIT_WORDS = "fatal: '/hosts/billing.git' does not appear to be a git repository";
const WITH_A_REASON: Array<[string, (why: string) => string]> = [
  ["the take offer", (why) => `checkout-api could not be read just now (${why}), so what is ready to take in fixture, and who has taken what, may be behind.`],
  ["the take offer's records", (why) => `checkout-web could not be read just now (${why}), so who has taken what there may be behind.`],
  ["the builder's step", (why) => `billing could not be read just now (${why}), so news from it may be behind.`],
  ["the plan's new place", (why) => `The plan of fixture moved to billing (/hosts/billing.git), which could not be read (${why}). ` +
    "If you reach billing by another address, tell me which."],
  ["the plan's new place", (why) => `The plan of fixture moved to billing (/hosts/billing.git), which could not be read (${why}), so this ` +
    "build carries on from the copy here; no other Unit of it can be taken until it can be read. If you reach billing by another address, tell me which."],
];
const WITH_NO_REASON: Array<[string, string]> = [["the lead's board", BOARD], ["the shared repository", SHARED]];

// A call of a step helper as `lookedAgain` takes it: the step, after the steps it printed on the way.
const taken = (step: Step, before: Step[] = []): Taken => ({ step, passed: [...before, step] });
const saying = (narration: string, ...lines: string[]): Step => ({ kind: "print", narration, change_notices: lines });

/** `lookedAgain` over two steps of the case's own: what it returned, how often it took the step again, and when. */
function looked(first: Taken, second: Step, args: string[] = []): { got: Step; again: number; firstAt: number; againAt: number } {
  let again = 0;
  let againAt = 0;
  const firstAt = Date.now();
  const got = lookedAgain(first, () => {
    again++;
    againAt = Date.now();
    return taken(second);
  }, args, "a case of its own");
  return { got, again, firstAt, againAt };
}

describe("the helper alone, on steps of the case's own", () => {
  test("a step that says no such line is the step itself, and nothing is taken again", () => {
    const first = saying("first", "refunds was merged.");
    const { got, again } = looked(taken(first), saying("second"));
    expect(got).toBe(first);
    expect(again).toBe(0);
  });

  test("a line with the time limit as its reason counts on every path that gives one, and a line that gives none counts as it is: the step once more", () => {
    const lines: Array<[string, string]> = [...WITH_A_REASON.map(([where, line]): [string, string] => [where, line(TIMED_OUT)]), ...WITH_NO_REASON];
    for (const [where, line] of lines) {
      expect(countedMiss(line), line).toBe(where);
      const { got, again } = looked(taken(saying("first", line)), saying("second"));
      expect([got.narration, again], line).toEqual(["second", 1]);
    }
    expect(reasonCounts(TIMED_OUT)).toBe(true);
    expect(reasonCounts(undefined)).toBe(true);
  });

  test("a line with git's own words is a repository that answered with an error: the step as it is, never taken again", () => {
    for (const [where, line] of WITH_A_REASON) {
      const said = line(GIT_WORDS);
      expect(missedLookShape(said), said).toBe(where);
      expect(countedMiss(said), said).toBeNull();
      const first = saying("first", said);
      const { got, again } = looked(taken(first), saying("second"));
      expect([got, again], said).toEqual([first, 0]);
    }
    expect(reasonCounts(GIT_WORDS)).toBe(false);
  });

  test("the person's /aidlc falls in a later second of the clock than the step that missed its look", () => {
    const { again, firstAt, againAt } = looked(taken(saying("first", BOARD)), saying("second"));
    expect(again).toBe(1);
    expect(Math.floor(againAt / 1000)).toBeGreaterThan(Math.floor(firstAt / 1000));
  });

  test("a second step that says such a line too fails the case, naming both steps", () => {
    const second = saying("second", SHARED);
    expect(() => looked(taken(saying("first", BOARD)), second)).toThrow(
      /^the team repository did not answer at two looks in a row, so this step cannot be checked on this machine \(the lead's board, then the shared repository, in a case of its own\): first \{.*"narration":"first".*\}; second \{.*"narration":"second".*\}$/,
    );
  });

  test("a line on a step the call passed through on its way, such as the draft step, is seen", () => {
    const draft = { kind: "print", commit_message_file: "draft.txt", change_notices: [BOARD] };
    expect(missedLook([draft, saying("first")])).toEqual({ line: BOARD, where: "the lead's board" });
    const { got, again } = looked(taken(saying("first"), [draft]), saying("second"));
    expect([got.narration, again]).toEqual(["second", 1]);
  });

  test("the first step's once-said lines come before the second's, each once, with their note; never the missed line, never an offer", () => {
    const approved = "The lead approved your change to the requirements.";
    const still = "refunds is still taken by alice.";
    // Said, and not a look that did not come back: git's own words.
    const answered = WITH_A_REASON[2][1](GIT_WORDS);
    const ownWay = "Run the switch it names when they say yes.";
    const first = {
      kind: "print", narration: "first", change_notices: [approved, BOARD, still, answered],
      change_notices_note: `${CHANGE_NOTICES_NOTE} ${ownWay}`, offers: [{ question: "Start refunds?" }],
    };
    const second = {
      kind: "print", narration: "second", change_notices: [still, "refunds was merged."],
      change_notices_note: CHANGE_NOTICES_NOTE, offers: [{ question: "Sign off refunds?" }],
    };
    const { got } = looked(taken(first), second);
    expect(got.narration).toBe("second");
    expect(got.change_notices).toEqual([approved, still, answered, "refunds was merged."]);
    expect(got.change_notices_note).toBe(`${CHANGE_NOTICES_NOTE} ${ownWay}`);
    expect(got.offers).toEqual([{ question: "Sign off refunds?" }]);
    // A second step with no note of its own keeps the first's; a first step with nothing said once leaves the second as it is.
    expect(looked(taken(first), { kind: "print", narration: "bare" }).got.change_notices_note).toBe(`${CHANGE_NOTICES_NOTE} ${ownWay}`);
    const plain = saying("second", "refunds was merged.");
    expect(looked(taken(saying("first", BOARD)), plain).got).toBe(plain);
  });

  test("a bare step, or one with --units or --lead-address, is taken again; the person's words, a stage, a pick, a claim or an entry are taken as they are", () => {
    expect([[], ["--units"], ["--lead-address", "/hosts/plan.git"], ["--units", "--lead-address", "/hosts/plan.git"]].map(looksAgainOn))
      .toEqual([true, true, true, true]);
    expect([
      ["--stage", "units-generation"], ["--request", "01995000"], ["take refunds"], ["--pick", "1"], ["--claim", "refunds"],
      ["--entry", "board"], ["--resume"], ["--skip", "nfr-design"], ["--lead-address"],
    ].map(looksAgainOn)).toEqual([false, false, false, false, false, false, false, false, false]);
    const first = saying("first", BOARD);
    const { got, again } = looked(taken(first), saying("second"), ["--stage", "units-generation"]);
    expect([got, again]).toEqual([first, 0]);
  });

  test("a question the engine puts once is taken as it is, since the person answers it; the take offer, the pick of a work to carry on a fresh clone asks in its place, and a board's offers are taken once more", () => {
    const takeLine = WITH_A_REASON[0][1](TIMED_OUT);
    for (const asks of ["team-handover", "unit-turned-down", "unit-move-onto", "unit-clone", "lead-plan-change"]) {
      const first = { kind: "ask", ask_type: asks, question: "first", change_notices: [BOARD] };
      expect(questionTakenAsItIs(first), asks).toBe(true);
      const { got, again } = looked(taken(first), saying("second"));
      expect([got, again], asks).toEqual([first, 0]);
    }
    for (const asks of ["unit-take", "intent-pick"]) {
      const first = { kind: "ask", ask_type: asks, question: "first", change_notices: [takeLine] };
      expect(questionTakenAsItIs(first), asks).toBe(false);
      const { got, again } = looked(taken(first), saying("second"));
      expect([got.narration, again], asks).toEqual(["second", 1]);
    }
    const board = { ...saying("first", BOARD), offers: [{ question: "Sign off refunds?" }] };
    expect(questionTakenAsItIs(board)).toBe(false);
    expect(looked(taken(board), saying("second")).again).toBe(1);
  });

  test("a question the engine asks again until it is answered, the sign-off and the amend question, is taken once more: the person's bare /aidlc does not answer it", () => {
    for (const asks of ["unit-signoff", "unit-amend"]) {
      const first = { kind: "ask", ask_type: asks, question: "first", change_notices: [BOARD] };
      const second = { kind: "ask", ask_type: asks, question: "second" };
      expect(questionTakenAsItIs(first), asks).toBe(false);
      const { got, again } = looked(taken(first), second);
      expect([got, again], asks).toEqual([second, 1]);
    }
  });

  test("a look once more that comes back says so in one line of the test's output, with the line it met and where; a step it does not take again says nothing", () => {
    const said = spyOn(console, "log").mockImplementation(() => {});
    try {
      looked(taken(saying("first", "refunds was merged.")), saying("second"));
      looked(taken(saying("first", BOARD)), saying("second"), ["--stage", "units-generation"]);
      expect(said).not.toHaveBeenCalled();
      looked(taken(saying("first", BOARD)), saying("second"));
      expect(said.mock.calls).toEqual([[`${LOOKED_AGAIN} (the lead's board, in a case of its own): ${BOARD}`]]);
      expect(LOOKED_AGAIN).toStartWith("look-again: ");
    } finally {
      said.mockRestore();
    }
  });

  test("an unattended run is taken as it is: the prompt's hook keeps no message of the person there, so a bare /aidlc earns no look", () => {
    expect([looksAgainIn(ENV), looksAgainIn({ ...ENV, AIDLC_UNATTENDED: "1" }), looksAgainIn({ ...ENV, AIDLC_UNATTENDED: "0" })])
      .toEqual([true, false, true]);
  });
});

// A project of the case's own, for the prompt's real hook to record the person's /aidlc in.
function project(): string {
  const dir = createTestProject();
  projects.push(dir);
  return dir;
}

// An engine of the case's own: each call prints the next of `steps` (the last again once they run out), and keeps
// what it was asked.
function cannedEngine(steps: Step[]): { orch: string; asked: () => string[][] } {
  const dir = tempDir("canned-engine");
  writeFileSync(join(dir, "steps.json"), JSON.stringify(steps));
  const orch = join(dir, "engine.ts");
  writeFileSync(orch, [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const asked = join(import.meta.dir, "asked.json");',
    "const calls: string[][] = existsSync(asked) ? JSON.parse(readFileSync(asked, \"utf-8\")) : [];",
    "calls.push(process.argv.slice(2));",
    "writeFileSync(asked, JSON.stringify(calls));",
    'const steps = JSON.parse(readFileSync(join(import.meta.dir, "steps.json"), "utf-8"));',
    "console.log(JSON.stringify(steps[Math.min(calls.length, steps.length) - 1]));",
    "",
  ].join("\n"));
  return { orch, asked: () => JSON.parse(readFileSync(join(dir, "asked.json"), "utf-8")) as string[][] };
}

// A host whose engine prints the case's own steps, as cannedEngine does, and whose chat starts with nothing to run;
// unattended when the case says so, as an unattended driver starts the tool.
class CannedHost extends ScopeHost {
  readonly asked: string[][] = [];
  constructor(proj: string, private readonly steps: Step[], unattended = false) {
    super(proj, process.env, { unattended });
  }

  override engine(...args: string[]): RunResult {
    this.asked.push(args);
    return { status: 0, stdout: `${JSON.stringify(this.steps[Math.min(this.asked.length, this.steps.length) - 1])}\n`, stderr: "" };
  }

  override sessionStartIfNew(): void {
    // The case's chat starts with no hook to run.
  }
}

// The person, whose lines the case keeps; the host's hooks tell the agent nothing for them.
const personOf = (said: string[]): PersonScript =>
  ({
    say: (words: string): string => {
      said.push(words);
      return "";
    },
  }) as unknown as PersonScript;

const MISSED_ASK = { kind: "ask", ask_type: "unit-take", question: "first", change_notices: [BOARD] };
const FRESH_ASK = { kind: "ask", ask_type: "unit-take", question: "second", change_notices: ["bob took checkout-ui."] };

describe("the wiring, on engines and hosts of the case's own", () => {
  test("team-build's next: on by default, the step once more after the person's /aidlc; off with the option", () => {
    const dir = project();
    const on = cannedEngine([saying("first", BOARD), saying("second")]);
    expect(next(dir, ENV, [], on.orch).narration).toBe("second");
    expect(on.asked()).toHaveLength(2);
    const off = cannedEngine([saying("first", BOARD), saying("second")]);
    expect(next(dir, ENV, [], off.orch, { lookAgain: false }).narration).toBe("first");
    expect(off.asked()).toHaveLength(1);
  });

  test("team-build's next: a step with the person's pick of a stage, and a call that stops at the draft, are taken as they are", () => {
    const dir = project();
    const picked = cannedEngine([saying("first", BOARD), saying("second")]);
    expect(next(dir, ENV, ["--stage", "units-generation"], picked.orch).narration).toBe("first");
    expect(picked.asked()).toHaveLength(1);
    const draft = { kind: "print", commit_message_file: "draft.txt", message: "Keep `fixture: one line` as it is.", change_notices: [BOARD] };
    const stopped = cannedEngine([draft, saying("second")]);
    expect(next(dir, ENV, [], stopped.orch, { stopAtDraft: true })).toEqual(draft);
    expect(stopped.asked()).toHaveLength(1);
  });

  test("an unattended run's step is taken as it is, by team-build's next and by the stand-in", () => {
    const dir = project();
    const engine = cannedEngine([saying("first", BOARD), saying("second")]);
    expect(next(dir, { ...ENV, AIDLC_UNATTENDED: "1" }, [], engine.orch).narration).toBe("first");
    expect(engine.asked()).toHaveLength(1);
    const said: string[] = [];
    const host = new CannedHost(dir, [MISSED_ASK, FRESH_ASK], true);
    expect(new AgentStandIn(host, personOf(said)).next().question).toBe("first");
    expect([said, host.asked.length]).toEqual([[], 1]);
  });

  test("a question put to the person is taken as it is, by team-build's next and by the stand-in", () => {
    const dir = project();
    const share = { kind: "ask", ask_type: "team-handover", question: "Do you want me to share the plan?", change_notices: [BOARD] };
    const engine = cannedEngine([share, saying("second")]);
    expect(next(dir, ENV, [], engine.orch)).toEqual(share);
    expect(engine.asked()).toHaveLength(1);
    const said: string[] = [];
    const host = new CannedHost(dir, [share, FRESH_ASK]);
    expect(new AgentStandIn(host, personOf(said)).next().question).toBe(share.question);
    expect([said, host.asked.length]).toEqual([[], 1]);
  });

  test("team-build's next: a line on the draft step the call passes is seen, and the step is taken once more", () => {
    const dir = project();
    writeFileSync(join(dir, "draft.txt"), "fixture: one line\n");
    const draft = { kind: "print", commit_message_file: "draft.txt", message: "Keep `fixture: one line` as it is.", change_notices: [BOARD] };
    const engine = cannedEngine([draft, saying("quiet"), saying("second")]);
    expect(next(dir, ENV, [], engine.orch).narration).toBe("second");
    expect(engine.asked()).toHaveLength(3);
  });

  test("the stand-in's next: on by default, after the person's /aidlc; off with the constructor's option", () => {
    const dir = project();
    const said: string[] = [];
    const host = new CannedHost(dir, [MISSED_ASK, FRESH_ASK]);
    expect(new AgentStandIn(host, personOf(said)).next().question).toBe("second");
    expect([said, host.asked.length]).toEqual([["/aidlc"], 2]);
    const quiet: string[] = [];
    const off = new CannedHost(dir, [MISSED_ASK, FRESH_ASK]);
    expect(new AgentStandIn(off, personOf(quiet), { lookAgain: false }).next().question).toBe("first");
    expect([quiet, off.asked.length]).toEqual([[], 1]);
  });

  test("the stand-in's drive and personTypes take their steps through it; the person's own words are taken as they are", () => {
    const dir = project();
    const until = (d: Directive): boolean => d.kind === "ask";
    for (const lookAgain of [true, false]) {
      const said: string[] = [];
      const agent = new AgentStandIn(new CannedHost(dir, [MISSED_ASK, FRESH_ASK]), personOf(said), { until, lookAgain });
      expect(agent.drive({ kind: "done", workflow_continues: true }).question, String(lookAgain)).toBe(lookAgain ? "second" : "first");
      expect(said).toEqual(lookAgain ? ["/aidlc"] : []);
    }
    const typed: string[] = [];
    expect(new AgentStandIn(new CannedHost(dir, [MISSED_ASK, FRESH_ASK]), personOf(typed)).personTypes("/aidlc").question).toBe("second");
    expect(typed).toEqual(["/aidlc", "/aidlc"]);
    const worded: string[] = [];
    const words = new CannedHost(dir, [MISSED_ASK, FRESH_ASK]);
    expect(new AgentStandIn(words, personOf(worded)).personTypes("take refunds").question).toBe("first");
    expect([worded, words.asked.length]).toEqual([["take refunds"], 1]);
  });
});

describe("the engine's own sentences, printed for real", () => {
  test("the lead's board, with a records repository renamed away: its line gives no reason and counts; personsNext's opt-out takes the step as it is", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    fetchRecords(home.dir);
    const api = hosts["checkout-api"];
    renameSync(api, `${api}-gone`);
    try {
      const step = personsNext(home.dir, personsChat("look-again-lead"), "look-again-lead", { lookAgain: false });
      expect(noticesOf(step), JSON.stringify(step).slice(0, 900)).toContain(BOARD);
      expect(missedLookShape(BOARD)).toBe("the lead's board");
    } finally {
      renameSync(`${api}-gone`, api);
    }
  });

  test("the take offer, with the plan's repository renamed away: its line gives git's own words, and the step is taken as it is", () => {
    const home = makePlanHomeWithRemote();
    const [repo, plan] = Object.entries(home.hosts)[0];
    const bob = cloneOf(home.remote, "bob");
    expect(next(bob).ask_type).toBe("unit-take");
    renameSync(plan, `${plan}-away`);
    try {
      const step = next(bob, { ...ENV, AIDLC_SESSION_OVERRIDE: "bob-later" });
      const said = noticesOf(step).filter((line) => line.startsWith(`${repo} could not be read just now (`));
      expect(said, JSON.stringify(step).slice(0, 900)).toHaveLength(1);
      expect(missedLookShape(said[0])).toBe("the take offer");
      expect(countedMiss(said[0])).toBeNull();
    } finally {
      renameSync(`${plan}-away`, plan);
    }
  });

  test("the take offer, with a repository of the plan's records renamed away: its line gives git's own words, and the step is taken as it is", () => {
    const home = makePlanHomeWithRemote();
    const bob = cloneOf(home.remote, "bob");
    expect(next(bob).ask_type).toBe("unit-take");
    const web = home.hosts["checkout-web"];
    renameSync(web, `${web}-away`);
    try {
      const step = next(bob, { ...ENV, AIDLC_SESSION_OVERRIDE: "bob-later" });
      const said = noticesOf(step).filter((line) => line.startsWith("checkout-web could not be read just now ("));
      expect(said, JSON.stringify(step).slice(0, 900)).toHaveLength(1);
      expect(missedLookShape(said[0])).toBe("the take offer's records");
      expect(countedMiss(said[0])).toBeNull();
    } finally {
      renameSync(`${web}-away`, web);
    }
  });

  test("the builder's step, with a repository of its records renamed away: its line gives git's own words, and the step is taken as it is", () => {
    const home = makePlanHome();
    const pay = teamWorkspace(home.hosts, "pay", ["billing"]);
    expect(run(UNIT, ["take", "refunds", "--plan", home.id8, "--from", home.hosts["checkout-api"]], pay).status).toBe(0);
    renameSync(home.hosts.billing, `${home.hosts.billing}.away`);
    try {
      const step = next(pay, { ...ENV, AIDLC_SESSION_OVERRIDE: "pay-records" });
      const said = noticesOf(step).filter((line) => line.startsWith("billing could not be read just now ("));
      expect(said, JSON.stringify(step).slice(0, 900)).toHaveLength(1);
      expect(missedLookShape(said[0])).toBe("the builder's step");
      expect(countedMiss(said[0])).toBeNull();
    } finally {
      renameSync(`${home.hosts.billing}.away`, home.hosts.billing);
    }
  });

  test("the plan's new place, renamed away after the lead moved the plan there: its line gives git's own words, and the step is taken as it is", () => {
    const home = makePlanHome();
    const pay = teamWorkspace(home.hosts, "pay", ["billing"]);
    expect(run(UNIT, ["take", "refunds", "--plan", home.id8, "--from", home.hosts["checkout-api"]], pay).status).toBe(0);
    const moved = run(UNIT, ["share", "--plan", "--repo", "billing"], home.dir);
    expect(moved.status, moved.out).toBe(0);
    renameSync(home.hosts.billing, `${home.hosts.billing}.away`);
    try {
      const step = next(pay, { ...ENV, AIDLC_SESSION_OVERRIDE: "pay-later" });
      const said = noticesOf(step).filter((line) => line.startsWith("The plan of fixture moved to billing ("));
      expect(said, JSON.stringify(step).slice(0, 900)).toHaveLength(1);
      expect(missedLookShape(said[0])).toBe("the plan's new place");
      expect(countedMiss(said[0])).toBeNull();
    } finally {
      renameSync(`${home.hosts.billing}.away`, home.hosts.billing);
    }
  });

  test("the shared repository, on team work with no Home Location whose remote does not answer: its line gives no reason and counts", () => {
    const { seed } = teamWalkSeed();
    git(seed, ["remote", "set-url", "origin", join(seed, "dead-remote")]);
    const step = next(seed, ENV, [], ORCH, { lookAgain: false });
    expect(noticesOf(step), JSON.stringify(step).slice(0, 900)).toContain(SHARED);
    expect(countedMiss(SHARED)).toBe("the shared repository");
  });
});

// A Unit still open to take and no result or proposal in the lead's copy, so the board's step does not look again
// by itself (teamHomeClaims looks again on its own only at a board with nothing left to take, or with news waiting):
// the look once more comes only from the person's message.
describe("what the look once more is for, on the lead's board", () => {
  test("a look that did not come back, then the repository back: the step once more after the person's /aidlc shows the Unit a teammate took", () => {
    const { hosts, home } = refundsTakenInClone();
    const api = hosts["checkout-api"];
    const session = "look-again-board-news";
    const chat = personsChat(session);
    renameSync(api, `${api}-gone`);
    const first = ((): Step => {
      try {
        return personsNext(home.dir, chat, session, { lookAgain: false });
      } finally {
        renameSync(`${api}-gone`, api);
      }
    })();
    expect(noticesOf(first), JSON.stringify(first).slice(0, 900)).toContain(BOARD);
    expect(String(first.narration)).not.toContain("taken by alice");
    const got = lookedAgain(taken(first), () => taken(personsNext(home.dir, chat, session, { lookAgain: false })), [], home.dir);
    expect(String(got.narration), JSON.stringify(got).slice(0, 900))
      .toMatch(/- refunds, payments space: building since \d{1,2} [A-Z][a-z]{2}, taken by alice/);
    expect(String(got.narration)).toMatch(/- checkout-ui[^\n]*open/);
    expect(noticesOf(got)).not.toContain(BOARD);
  });

  test("a second look that does not come back either, the repository still away: the case fails, naming both steps", () => {
    const { hosts, home } = refundsTakenInClone();
    const api = hosts["checkout-api"];
    const session = "look-again-board-twice";
    renameSync(api, `${api}-gone`);
    try {
      expect(() => personsNext(home.dir, personsChat(session), session))
        .toThrow(/^the team repository did not answer at two looks in a row, so this step cannot be checked on this machine \(the lead's board, then the lead's board, in /);
    } finally {
      renameSync(`${api}-gone`, api);
    }
  });
});
