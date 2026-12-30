// covers: subcommand:aidlc-unit:assign, subcommand:aidlc-unit:take, subcommand:aidlc-unit:push, subcommand:aidlc-unit:turned-down, subcommand:aidlc-unit:propose, subcommand:aidlc-unit:amend, function:reopenTurnedDownBuild, subcommand:aidlc-unit:sign-off
//
// No step the build-out adds hands the person the same thing twice. Each walk
// runs a step's own command as the agent would (from the project's tool tree,
// with the person's words filled in) and then asks for the next step, and the
// next step is never the same step for the same thing. A command that is
// refused names a way on, and following it leads somewhere else. Walks: the
// lead shares the plan; a teammate takes, pushes, goes back to main, is
// turned down, goes back to Code Generation and pushes again from main; the
// home answers two proposals; no step met tells the person what to type
// (tellsWhatToType), and every step is a kind each harness's skill acts on
// in a fresh chat (kindsEverySkillHandles). Then each step that waits on an answer the person
// did not give yet, and each way on from a push or a take that could not go as
// it was (a push their own change is in the way of waits for it to be out of
// the way; the team's approval of its last stage goes on to the push): none
// hands them the same thing again. A print with no offers reads as before.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { asLeadsOwnCheckout } from "../harness/team-unit-merge.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  removeWorkspaceRecord,
} from "../harness/fixtures.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  codeGeneratedAgain,
  codeHost,
  DEPENDENCIES,
  ENV,
  finishBuild,
  git,
  HOME_RECORD,
  hook,
  homeState,
  makeHome,
  mergeOnHost,
  next,
  personsChat,
  personsNext,
  planWordAt,
  recordHost,
  refundsTakenInClone,
  run,
  STATE,
  kindsEverySkillHandles,
  tellsWhatToType,
  tempDir,
  UNIT,
  UTILITY,
  GIT_ENV,
  inSpace,
  takeIn,
  commitMessage,
  expectDraftStep,
  ORCH,
  ticketKeyHook,
  sharePlan,
  planFrom,
  planRefOf,
} from "../harness/team-build.ts";
import { COMPARE, leadChangesInput, MONTHLY, stepAfter, withOwnChange } from "../harness/shared-input-change.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript } from "../harness/scope-run.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

type Step = Record<string, unknown>;

// What a step is about: two steps with the same key hand the person the same thing.
function key(step: Step): string {
  return JSON.stringify([step.kind, step.ask_type ?? null, step.stage ?? null, step.unit ?? null,
    step.kind === "print" || step.kind === "notice" ? step.message : null, step.kind === "print" ? step.narration ?? null : null,
    step.kind === "ask" ? step.question : null, ((step.offers ?? []) as Array<{ question: string }>).map((offer) => offer.question)]);
}

// The project's own tool tree, so a command runs exactly as the engine printed it.
function withTools(dir: string): string {
  cpSync(AIDLC_SRC, join(dir, ".claude"), { recursive: true });
  return dir;
}

// A command as the agent runs it: the person's words written to the request
// file it names, as the agent writes them with its file tool.
function runPrinted(dir: string, env: NodeJS.ProcessEnv, command: string): { status: number; out: string } {
  for (const match of command.matchAll(/--request-file (\S+)/g)) {
    mkdirSync(join(dir, match[1], ".."), { recursive: true });
    writeFileSync(join(dir, match[1]), "yes, go ahead\n");
  }
  const r = spawnSync("bash", ["-c", bashLine(command)], { cwd: dir, encoding: "utf-8", env });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function choice(step: Step, label: string): string {
  const picked = (step.choices as Array<{ label: string; command?: string }>).find((entry) => entry.label === label);
  expect(picked?.command, JSON.stringify(step)).toBeDefined();
  return picked!.command!;
}

function printed(step: Step): string {
  const command = /`(bun [^`]+)`/.exec(String(step.message))?.[1];
  expect(command, JSON.stringify(step)).toBeDefined();
  return command!;
}

// Run the step's command, then the next step: never the same step again. A
// refusal names a way on (a command in backticks), and that leads elsewhere.
// What the person reads of a step: none of it tells them what to type. And
// its kind is one every harness's skill acts on in a fresh chat.
let handled: Set<string> | undefined;
function readsAsOffers(step: Step): void {
  handled ??= kindsEverySkillHandles();
  expect(tellsWhatToType(step.question, step.message, step.narration, step.choices, step.offers, step.change_notices), JSON.stringify(step))
    .toBe(false);
  expect(handled.has(String(step.kind)), `no skill's step table knows ${String(step.kind)}: ${JSON.stringify(step)}`).toBe(true);
}

function movesOn(dir: string, env: NodeJS.ProcessEnv, step: Step, command: string, words: string[] = []): Step {
  readsAsOffers(step);
  const ran = runPrinted(dir, env, command);
  if (ran.status !== 0) {
    const way = /`(bun [^`]+)`/.exec(ran.out)?.[1];
    expect(way, `refused with no way on: ${ran.out}`).toBeDefined();
    const after = runPrinted(dir, env, way!);
    expect(after.out).not.toBe(ran.out);
  }
  const after = next(dir, env, words);
  expect(key(after), `the same step came back after ${command}: ${JSON.stringify(after)}`).not.toBe(key(step));
  readsAsOffers(after);
  return after;
}

describe("no step of the build-out comes back after its own command ran", () => {
  test("the lead shares the plan, a teammate takes, pushes, is turned down and goes back to Code Generation", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts });
    withTools(home.dir);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    // Sharing the plan with the teams is asked once; its yes pushes it, and the board follows.
    const share = next(home.dir);
    expect(share.ask_type, JSON.stringify(share)).toBe("team-handover");
    movesOn(home.dir, ENV, share, choice(share, "Share the plan"));
    // A teammate asks what they can take and takes refunds from the offer, from the space they work in; the
    // offer is not put again.
    const alice = withTools(cloneOf(home.remote, "alice"));
    for (const [name, host] of Object.entries(hosts)) cloneCode(host, alice, name, "alice");
    inSpace(alice, "payments");
    const take = next(alice, ENV, ["--units"]);
    expect(take.ask_type, JSON.stringify(take)).toBe("unit-take");
    movesOn(alice, ENV, take, choice(take, "Start refunds"));
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
    // The team's push at the end of its build.
    const chat = personsChat("t-unit-no-loops-team");
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-no-loops-team", prompt: "build refunds" }).status).toBe(0);
    codeGenerated(alice, record);
    finishBuild(record);
    // The person approved the last stage: their earlier turns are spent.
    appendAuditEntry("GATE_APPROVED", { Stage: "code-generation" }, alice, basename(record), "payments");
    const push = next(alice, ENV);
    expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
    movesOn(alice, ENV, push, choice(push, "Push"));
    // The way back to main the push's line offered.
    for (const repo of Object.keys(hosts)) git(join(alice, repo), ["switch", "-q", "main"]);
    // The lead turns refunds down; the team's way back runs and is not offered again.
    git(home.dir, ["fetch", "-q", "origin"]);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "billing needs the ledger entry"], home.dir);
    expect(down.status, down.out).toBe(0);
    const asked = personsNext(alice, chat, "t-unit-no-loops-team");
    expect(asked.ask_type, JSON.stringify(asked)).toBe("unit-turned-down");
    readsAsOffers(asked);
    // Not now; at the next /aidlc it is offered again, as a step every skill acts on, and the offer takes it back.
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-no-loops-team", prompt: "not now" }).status).toBe(0);
    const ask = personsNext(alice, chat, "t-unit-no-loops-team");
    expect(ask.kind, JSON.stringify(ask)).toBe("print");
    expect(key(ask)).not.toBe(key(asked));
    readsAsOffers(ask);
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-no-loops-team", prompt: "yes, take it back" }).status).toBe(0);
    const redo = runPrinted(alice, chat, offered(ask, "Take refunds back to Code Generation"));
    expect(redo.status, redo.out).toBe(0);
    const jump = /`(bun (?:--config=\S+ --no-env-file )?\S+aidlc-jump\.ts execute [^`]+)`/.exec(redo.out)?.[1];
    expect(jump, redo.out).toBeDefined();
    const guard = hook(alice, chat, {
      hook_event_name: "PreToolUse", session_id: "t-unit-no-loops-team", tool_name: "Bash", tool_input: { command: jump },
    });
    expect(guard.status, guard.out).toBe(0);
    const back = movesOn(alice, chat, ask, jump!);
    expect(back.kind, JSON.stringify(back)).toBe("run-stage");
    expect(back.stage).toBe("code-generation");
    // Code Generation again, on main, approved: the end offers the push, not the redo, and the push goes.
    codeGeneratedAgain(alice);
    finishBuild(record);
    appendAuditEntry("GATE_APPROVED", { Stage: "code-generation" }, alice, basename(record), "payments");
    const again = next(alice, ENV);
    expect(again.ask_type, JSON.stringify(again)).toBe("unit-push");
    const sent = movesOn(alice, ENV, again, choice(again, "Push"));
    expect(JSON.stringify(sent)).not.toContain("back to Code Generation");
    expect(git(hosts.billing, ["show", "refunds:lib/refund.ts"])).toBe("export const refund = 2;");
  });

  test("the home answers a proposal once, approved or turned down, and is not asked it again", () => {
    for (const answer of ["approve", "reject"]) {
      const taken = refundsTakenInClone();
      withTools(taken.home.dir);
      const copy = join(taken.record, "inception", "requirements-analysis", "requirements.md");
      writeFileSync(copy, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
      expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice).status).toBe(0);
      git(taken.home.dir, ["fetch", "-q", "origin"]);
      const ask = next(taken.home.dir, ENV);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-amend");
      const command = String(ask.amend_command).replace("<approve|reject>", answer);
      movesOn(taken.home.dir, ENV, ask, command);
    }
  });
});

type Offer = { question: string; choices: Array<{ label: string; command?: string }> };

function offered(step: Step, label: string): string {
  const command = ((step.offers ?? []) as Offer[]).flatMap((offer) => offer.choices).find((entry) => entry.label === label)?.command;
  expect(command, JSON.stringify(step)).toBeDefined();
  return command!;
}

function teamsHome(): ReturnType<typeof makeHome> {
  const home = makeHome();
  withTools(home.dir);
  expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
  return home;
}

describe("a step that waits on the person, and every way on the round added, never comes back for the same thing", () => {
  test("a Unit the lead asks to build here: the board's command for it moves on to building it", () => {
    const home = teamsHome();
    const chat = { ...ENV, AIDLC_SESSION_OVERRIDE: "t-unit-no-loops-lead" };
    // Not now to the share: the step after it is the board, every Unit waiting on the plan, with its offers (put once in the chat).
    const share = next(home.dir, chat);
    expect(share.ask_type, JSON.stringify(share)).toBe("team-handover");
    const board = movesOn(home.dir, chat, share, choice(share, "Not now"));
    expect(board.kind, JSON.stringify(board)).toBe("print");
    expect(String(board.narration)).toContain("- checkout-ui, waiting: the plan is not shared yet");
    // The lead's words to build checkout-ui here run the board's own command for them.
    const here = /`([^`]*assign --here <unit>[^`]*)`/.exec(String(board.board_note ?? ""))?.[1];
    expect(here, JSON.stringify(board)).toBeDefined();
    const built = movesOn(home.dir, chat, board, here!.replace("<unit>", "checkout-ui"));
    expect(built, JSON.stringify(built)).toMatchObject({ kind: "run-stage", unit: "checkout-ui" });
  });

  test("the lead's sign-off and a team's proposal after not now: the board's offer answers each, once", () => {
    const { home, alice, record } = refundsTakenInClone();
    withTools(home.dir);
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "not now" }, home.dir);
    const board = next(home.dir);
    expect(board.kind, JSON.stringify(board)).toBe("print");
    movesOn(home.dir, ENV, board, offered(board, "Sign it off"));
    // A team's proposal, not answered at once: the board's offer answers it.
    const taken = refundsTakenInClone();
    withTools(taken.home.dir);
    writeFileSync(join(taken.record, "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 refunds, faster.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "faster refunds"], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    expect(next(taken.home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "later" }, taken.home.dir);
    const later = next(taken.home.dir);
    movesOn(taken.home.dir, ENV, later, offered(later, "Approve it"));
  });

  test("a team that changed its copy: the offer to send it home, once", () => {
    const { alice, record } = refundsTakenInClone();
    withTools(alice);
    writeFileSync(join(record, "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 refunds, faster.\n");
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-propose");
    movesOn(alice, ENV, ask, choice(ask, "Put it on the record"));
  });

  for (const words of ["1", "2", "what is this about?"]) {
    test(`the lead's change of a shared input a team's own copy stands over: whether to compare, once, answered with ${words}`, () => {
      const row = withOwnChange(refundsTakenInClone());
      leadChangesInput(row, MONTHLY);
      const ask = stepAfter(row.alice, "alice-chat");
      expect(ask.ask_type, JSON.stringify(ask)).toBe(COMPARE);
      readsAsOffers(ask);
      const steps = [stepAfter(row.alice, "alice-chat", words), next(row.alice), stepAfter(row.alice, "alice-later")];
      expect(steps.map((step) => step.ask_type)).toEqual([undefined, undefined, undefined]);
    });
  }

  test("the push: a repo the plan did not list goes with it; a result a rule of the lead's host refuses is not offered again in that chat", () => {
    const { hosts, alice, record } = refundsTakenInClone();
    withTools(alice);
    codeGenerated(alice, record);
    cloneCode(codeHost("ledger"), alice, "ledger", "alice");
    writeFileSync(join(alice, "ledger", "entries.ts"), "export const entry = 1;\n");
    const manifest = join(record, "construction", "refunds", "code-generation", "source-manifest.json");
    const written = JSON.parse(readFileSync(manifest, "utf-8")) as { writes: Array<{ repo: string; path: string }> };
    written.writes.push({ repo: "ledger", path: "entries.ts" });
    writeFileSync(manifest, `${JSON.stringify(written, null, 2)}\n`);
    finishBuild(record);
    // refunds's record is in checkout-api, whose host refuses records by a rule.
    const hostHook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hostHook, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/aidlc/claims/*|refs/heads/aidlc/claims/*) exit 1;; esac; done\n");
    chmodSync(hostHook, 0o755);
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-push" };
    const push = next(alice, chat);
    expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
    // Said once with the push: the step after is the build's end, never the offer again.
    const end = movesOn(alice, chat, push, choice(push, "Push"));
    expect(end.ask_type ?? null, JSON.stringify(end)).not.toBe("unit-push");
    expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toContain("- **Unit Push**: unsent");
    // Once it is let through, the person's own word sends it.
    writeFileSync(hostHook, "#!/bin/sh\nexit 0\n");
    expect(runPrinted(alice, chat, choice(push, "Push")).status).toBe(0);
    expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toContain("- **Unit Push**: pushed");
  });

  test("the team approves its build's last stage: the report says the workflow goes on, and the next step offers the push", () => {
    const { alice } = refundsTakenInClone();
    cpSync(join(REPO_ROOT, "dist", "claude"), alice, { recursive: true, force: false, errorOnExist: false });
    const host = hostFor("claude", alice, GIT_ENV);
    const person = new PersonScript(host);
    const agent = new AgentStandIn(host, person, {
      units: ["refunds"],
      codeRepo: () => [{ repo: "billing" }],
      until: (d: Directive) => d.kind === "ask" && d.ask_type === "unit-push",
    });
    // What each report answered, as the agent reads it.
    const reports: Array<{ stage: string; out: Record<string, unknown> }> = [];
    const report = agent.report.bind(agent);
    agent.report = (stage: string, ...args: string[]) => {
      const out = report(stage, ...args);
      reports.push({ stage, out });
      return out;
    };
    host.sessionStart("startup");
    person.say("/aidlc");
    const end = agent.drive(agent.next());
    expect(end.ask_type, JSON.stringify(end)).toBe("unit-push");
    const approved = reports.filter((entry) => entry.stage === "code-generation" && entry.out.kind === "done").at(-1);
    expect(approved?.out.workflow_continues, JSON.stringify(reports.map((entry) => [entry.stage, entry.out.kind, entry.out.workflow_continues ?? null])))
      .toBe(true);
    readsAsOffers(end);
  });

  test("after a turn-down, the redo's Code Generation approved through the real report: the push is offered, never the redo again", () => {
    const { home, alice } = refundsTakenInClone();
    cpSync(join(REPO_ROOT, "dist", "claude"), alice, { recursive: true, force: false, errorOnExist: false });
    const host = hostFor("claude", alice, GIT_ENV);
    const person = new PersonScript(host);
    const agent = new AgentStandIn(host, person, {
      units: ["refunds"],
      codeRepo: () => [{ repo: "billing" }],
      until: (d: Directive) => (d.kind === "ask" && (d.ask_type === "unit-push" || d.ask_type === "unit-turned-down")) ||
        (d.kind === "print" && JSON.stringify(d.offers ?? []).includes("back to Code Generation")),
    });
    // The person picks a choice; the agent runs its command.
    const take = (d: Directive, label: string): Directive => {
      const choices = d.choices as Array<{ label: string; command?: string }>;
      person.pick(String(d.question), choices.map((entry) => entry.label), label);
      const ran = host.bash(choices.find((entry) => entry.label === label)!.command!);
      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      return JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as Directive;
    };
    host.sessionStart("startup");
    person.say("/aidlc");
    const built = agent.drive(agent.next());
    expect(built.ask_type, JSON.stringify(built)).toBe("unit-push");
    take(built, "Push");
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "billing needs the ledger entry"], home.dir).status).toBe(0);
    person.say("/aidlc");
    const down = agent.next();
    expect(down.ask_type, JSON.stringify(down)).toBe("unit-turned-down");
    const end = agent.drive(take(down, "Take refunds back to Code Generation"));
    expect(end.ask_type, JSON.stringify(end)).toBe("unit-push");
  });

  test("the push again with their own change in the way of the Unit's branch: refused in git's words, not offered again until it is out of the way, then it goes", () => {
    const { hosts, alice, record } = refundsTakenInClone();
    withTools(alice);
    codeGenerated(alice, record);
    finishBuild(record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const billing = join(alice, "billing");
    for (const repo of Object.keys(hosts)) git(join(alice, repo), ["switch", "-q", "main"]);
    writeFileSync(join(billing, "README.md"), "# billing\n\nnew\n");
    git(billing, ["commit", "-q", "-am", "readme"]);
    codeGeneratedAgain(alice);
    appendAuditEntry("GATE_APPROVED", { Stage: "code-generation" }, alice, basename(record), "payments");
    const push = next(alice, ENV);
    expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
    readsAsOffers(push);
    // They edit that file again while the question is up, then say yes.
    writeFileSync(join(billing, "README.md"), "# billing\n\nnew, still editing\n");
    const refused = runPrinted(alice, ENV, choice(push, "Push"));
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("README.md");
    expect(refused.out).toContain("once they are committed or put aside, I can push refunds.");
    const waits = next(alice, ENV);
    expect(key(waits), JSON.stringify(waits)).not.toBe(key(push));
    readsAsOffers(waits);
    git(billing, ["commit", "-q", "-am", "readme, done"]);
    const ready = next(alice, ENV);
    expect(ready.ask_type, JSON.stringify(ready)).toBe("unit-push");
    movesOn(alice, ENV, ready, choice(ready, "Push"));
  });

  test("a commit message their hook refuses: the way on, followed with the person's message, goes, and no step puts the same push as if nothing happened", () => {
    const { hosts, alice, record } = refundsTakenInClone((clone) => {
      withTools(clone);
    });
    codeGenerated(alice, record);
    finishBuild(record);
    for (const repo of Object.keys(hosts)) ticketKeyHook(join(alice, repo));
    // The agent's own step first, said to nobody: it drafts the message, here keeping today's, and runs next.
    const draft = next(alice, ENV, [], ORCH, { stopAtDraft: true });
    const file = expectDraftStep(alice, draft);
    readsAsOffers(draft);
    const push = next(alice, ENV, [], ORCH, { stopAtDraft: true });
    expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
    expect(key(push), JSON.stringify(push)).not.toBe(key(draft));
    readsAsOffers(push);
    // Push: their hook refuses the message, and the line says the one way on, in plain words.
    const refused = runPrinted(alice, ENV, choice(push, "Push"));
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("If it is the commit message, tell me the one to use, and I will commit with it and push again.");
    expect(tellsWhatToType(refused.out)).toBe(false);
    // The next step says the push did not go through: never the same question.
    const after = next(alice, ENV, [], ORCH, { stopAtDraft: true });
    expect(after.ask_type, JSON.stringify(after)).toBe("unit-push");
    expect(key(after), JSON.stringify(after)).not.toBe(key(push));
    readsAsOffers(after);
    // They give a message: the agent writes it where the step says, in place of the one shown, and runs the choice's command.
    expect(after.commit_message_file).toBe(file);
    const withTheirs = (text: string): { status: number; out: string } => {
      commitMessage(alice, record, text);
      return runPrinted(alice, ENV, choice(after, "Push"));
    };
    // A message the hook refuses too: the same way on, and the step after it still says so, never the first question.
    const second = withTheirs("PAY12 add refunds\n");
    expect(second.status).not.toBe(0);
    expect(second.out).toContain("If it is the commit message, tell me the one to use");
    const still = next(alice, ENV, [], ORCH, { stopAtDraft: true });
    expect(key(still), JSON.stringify(still)).not.toBe(key(push));
    readsAsOffers(still);
    // A message that fits goes, and the push is not put again.
    const sent = withTheirs("PAY-12 add refunds\n");
    expect(sent.status, sent.out).toBe(0);
    for (const host of Object.values(hosts)) expect(git(host, ["log", "--format=%s", "main..refunds"])).toBe("PAY-12 add refunds");
    const end = next(alice, ENV);
    expect(end.ask_type ?? null, JSON.stringify(end)).not.toBe("unit-push");
    readsAsOffers(end);
  });

  test("a merge under way on the Unit's branch: the push question offers to finish it, a push without that yes commits nothing over it, and the yes goes", () => {
    const { alice, record } = refundsTakenInClone();
    withTools(alice);
    codeGenerated(alice, record);
    finishBuild(record);
    const billing = join(alice, "billing");
    // A merge left resolved but not committed on the Unit's branch.
    git(billing, ["switch", "-q", "-c", "refunds"]);
    writeFileSync(join(billing, "NOTES.md"), "theirs\n");
    git(billing, ["add", "NOTES.md"]);
    git(billing, ["commit", "-q", "-m", "theirs"]);
    git(billing, ["switch", "-q", "-c", "side", "main"]);
    writeFileSync(join(billing, "SIDE.md"), "side\n");
    git(billing, ["add", "SIDE.md"]);
    git(billing, ["commit", "-q", "-m", "side"]);
    git(billing, ["switch", "-q", "refunds"]);
    git(billing, ["merge", "--no-commit", "--no-ff", "side"]);
    // The push question offers to finish it with the push, once; a push
    // without that yes commits nothing over it.
    const push = next(alice, ENV);
    expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
    expect(String(push.question)).toContain("billing is in the middle of a merge on refunds, with nothing left to resolve.");
    readsAsOffers(push);
    const refused = run(UNIT, ["push"], alice);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toContain("billing is in the middle of a merge, so nothing was committed or pushed.");
    movesOn(alice, ENV, push, choice(push, "Finish the merge and push"));
  });

  test("a take: a Unit the home started is refused with a way on that does not offer it; an open Unit starts from the person's own space", () => {
    // checkout-ui started at the home before teams were chosen: the home's walk keeps it.
    const home = makeHome();
    withTools(home.dir);
    appendAuditEntry("UNIT_STARTED", { Stage: "functional-design", Unit: "checkout-ui", "Run floor": "0" }, home.dir);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    const homeStep = next(home.dir);
    expect(homeStep.unit, JSON.stringify(homeStep)).toBe("checkout-ui");
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    sharePlan(home);
    const carol = withTools(cloneOf(home.remote, "carol"));
    // The agent's own command for the home's Unit: refused, with a way on that does not offer it again.
    const refused = runPrinted(carol, ENV, `bun .claude/tools/aidlc-unit.ts take checkout-ui --home ${HOME_RECORD}`);
    expect(refused.status).not.toBe(0);
    const way = /`(bun [^`]+)`/.exec(refused.out)?.[1];
    expect(way, refused.out).toBeDefined();
    const after = runPrinted(carol, ENV, way!);
    expect(after.status, after.out).toBe(0);
    expect(after.out).not.toContain("Start checkout-ui");
    // An open Unit nobody started, from the default space: started there, from the plan the lead shared.
    const other = teamsHome();
    sharePlan(other);
    git(other.dir, ["add", "-A"]);
    git(other.dir, ["commit", "-q", "-m", "teams"]);
    git(other.dir, ["push", "-q", "origin", "main"]);
    const dana = withTools(cloneOf(other.remote, "dana"));
    const offer = next(dana);
    expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
    movesOn(dana, ENV, offer, choice(offer, "Start checkout-ui"));
  });

  test("a fresh clone while the home builds the walking skeleton: the waiting step is one every harness's skill acts on, and ends the turn", () => {
    const dependencies = "# Unit dependencies\n\n```yaml\nunits:\n  - name: orders\n    depends_on: []\n" +
      "  - name: refunds\n    depends_on: [orders]\n  - name: checkout-ui\n    depends_on: [orders]\n```\n";
    const home = makeHome({ dependencies, state: homeState().replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on") });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    asLeadsOwnCheckout(home.dir);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    sharePlan(home);
    const alice = withTools(cloneOf(home.remote, "alice"));
    const waiting = next(alice);
    expect(waiting.kind, JSON.stringify(waiting)).toBe("print");
    expect(String(waiting.narration)).toContain("The lead builds orders first; every other Unit waits for it.");
    // Carrying the home's work on is offered only in the checkout that made the plan, never to a teammate.
    expect(waiting.offers, JSON.stringify(waiting)).toBeUndefined();
    expect(waiting.message).toBe("Say the line above, then end the turn.");
    readsAsOffers(waiting);
  });

  test("mid-stage at the home, the lead says a team's Unit was turned down: the step carries the command, the board reads fresh, and the team hears it", () => {
    const { home, alice, record } = refundsTakenInClone();
    withTools(home.dir);
    // The lead asks to build checkout-ui here.
    const here = run(UNIT, ["assign", "--here", "checkout-ui", "--person-words", "build checkout-ui here"], home.dir);
    expect(here.status, here.out).toBe(0);
    const own = next(home.dir, ENV);
    expect(own.unit, JSON.stringify(own)).toBe("checkout-ui");
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    // Where every Unit stands, as the lead asks: read as the home has it now.
    const board = runPrinted(home.dir, ENV, "bun .claude/tools/aidlc-orchestrate.ts team-board");
    expect(board.status, board.out).toBe(0);
    expect(board.out).toContain("- refunds, payments space: built by alice, checkout-api not merged yet, billing not merged yet (0 of 2 merged)");
    const step = next(home.dir, ENV);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    const command = /`([^`]*turned-down <unit> --repo <repo>[^`]*)`/.exec(String(step.board_note ?? ""))?.[1];
    expect(command, JSON.stringify(step).slice(0, 400)).toBeDefined();
    const down = runPrinted(home.dir, ENV, command!.replace("<unit>", "refunds").replace("<repo>", "billing"));
    expect(down.status, down.out).toBe(0);
    expect(planWordAt(home, "refunds")?.turned_down).toBeDefined();
    // The team, mid-build, hears it at its next step.
    const heard = next(alice, ENV);
    expect((heard.change_notices ?? []) as string[], JSON.stringify(heard)).toContain(
      'refunds was turned down in billing by the lead: "yes, go ahead".',
    );
  });

  test("team-board at a team home is the home's own board: the same text as its step's board for the same state", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    withTools(home.dir);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const step = next(home.dir, ENV);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    const board = runPrinted(home.dir, ENV, "bun .claude/tools/aidlc-orchestrate.ts team-board");
    expect(board.status, board.out).toBe(0);
    expect(board.out.trim()).toBe(String(step.narration));
    // A query: after a merge it shows it and writes nothing; the step then shows the same and records it.
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    const planRef = planRefOf(home.id8);
    const planBefore = git(recordHost(home), ["rev-parse", planRef]);
    const rowsBefore = readAuditShardEvents(home.dir).length;
    const merged = runPrinted(home.dir, ENV, "bun .claude/tools/aidlc-orchestrate.ts team-board");
    expect(merged.out).toContain("- refunds, payments space: built by alice, checkout-api merged, billing not merged yet (1 of 2 merged)");
    expect(git(recordHost(home), ["rev-parse", planRef])).toBe(planBefore);
    expect(readAuditShardEvents(home.dir)).toHaveLength(rowsBefore);
    const after = next(home.dir, ENV);
    expect(merged.out.trim()).toBe(String(after.narration));
    expect(git(recordHost(home), ["rev-parse", planRef])).not.toBe(planBefore);
  });

  test("a copy of the lead's own checkout with nothing to take: carrying the work on here is offered, recommended, and taking it moves on", () => {
    const { home } = refundsTakenInClone();
    // The plan's rows are in the lead's own checkout's shard, as after the lead's Inception.
    asLeadsOwnCheckout(home.dir);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "plan approved"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const took = takeIn("web", ["checkout-ui", ...planFrom(home)], cloneOf(home.remote, "carol"));
    expect(took.status, took.out).toBe(0);
    // A clone made under the lead's own git name is a clone all the same: carrying the work on is not offered there.
    const clone = next(withTools(cloneOf(home.remote, "lead")), ENV);
    expect(String(clone.narration), JSON.stringify(clone)).toEndWith(" reporting can start early once refunds is pushed. There's nothing you can start yet; ask me again once refunds is pushed.");
    expect(clone.offers).toBeUndefined();
    // A copy of the lead's checkout keeps its clone id, so the plan's rows are its own.
    const leadsCopy = (): string => {
      const dir = withTools(cloneOf(home.remote, "lead"));
      cpSync(join(home.dir, "aidlc", ".aidlc-engine", "clone-id"), join(dir, "aidlc", ".aidlc-engine", "clone-id"));
      return dir;
    };
    const laptop = leadsCopy();
    const step = next(laptop, ENV);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(String(step.narration)).toEndWith(" reporting can start early once refunds is pushed. There's nothing you can start yet; ask me again once refunds is pushed.");
    const offer = (step.offers as Offer[] | undefined)?.[0];
    expect(offer?.question, JSON.stringify(step)).toBe("Do you want me to carry on fixture here, as the lead? I'd carry it on here, since you led it so far.");
    expect(offer!.choices.find((entry) => (entry as { recommended?: true }).recommended)?.label).toBe("Carry on fixture here, as the lead");
    readsAsOffers(step);
    // The pick's own print names the switch to run, then the next step: the home's.
    const pick = runPrinted(laptop, ENV, offered(step, "Carry on fixture here, as the lead"));
    expect(pick.status, pick.out).toBe(0);
    expect(runPrinted(laptop, ENV, printed(JSON.parse(pick.out) as Step)).status).toBe(0);
    const after = next(laptop, ENV);
    expect(key(after), JSON.stringify(after)).not.toBe(key(step));
    readsAsOffers(after);
    // Once in a chat: the next look in the same chat says where things stand, and offers it no more.
    const chat = { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-laptop" };
    const desk = leadsCopy();
    expect((next(desk, chat, [], ORCH, { lookAgain: false }).offers as Offer[] | undefined)?.length).toBe(1);
    expect(next(desk, chat).offers).toBeUndefined();
    // A second chat on that clone hears it once too, and switching between them offers it to neither again.
    const other = { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-desk-2" };
    expect((next(desk, other, [], ORCH, { lookAgain: false }).offers as Offer[] | undefined)?.length).toBe(1);
    expect(next(desk, chat).offers).toBeUndefined();
    expect(next(desk, other).offers).toBeUndefined();
    // A teammate's clone of the same workspace hears where things stand, and is offered nothing it should not take.
    const bob = withTools(cloneOf(home.remote, "bob"));
    expect(next(bob, ENV).offers).toBeUndefined();
  });

  test("a clone where nothing is ready: words for new work start it, and the take opens once the home moves", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    // checkout-ui taken too: only reporting is left, and it waits on refunds.
    const carol = takeIn("web", ["checkout-ui", ...planFrom(home)], cloneOf(home.remote, "carol"));
    expect(carol.status, carol.out).toBe(0);
    const dana = withTools(cloneOf(home.remote, "dana"));
    expect(run(UTILITY, ["space-create", "data"], dana).status).toBe(0);
    expect(run(UTILITY, ["space", "data"], dana).status).toBe(0);
    const waiting = next(dana);
    expect(waiting.kind, JSON.stringify(waiting)).toBe("print");
    readsAsOffers(waiting);
    const erin = withTools(cloneOf(home.remote, "erin"));
    expect(run(UTILITY, ["space-create", "data"], erin).status).toBe(0);
    expect(run(UTILITY, ["space", "data"], erin).status).toBe(0);
    expect(key(next(erin, ENV, ["build", "a", "ledger", "export"]))).not.toBe(key(waiting));
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    const ready = next(dana);
    expect(ready.ask_type, JSON.stringify(ready)).toBe("unit-take");
    movesOn(dana, ENV, ready, choice(ready, "Start reporting"));
  });
});

// refunds pushed; dana of data takes reporting, whose plan lists both repos,
// early on its branch (and, when pushedFirst, pushes it); refunds then merges
// into main the given way in both repos and the home records it done.
const REPORTING_IN_BOTH = DEPENDENCIES.replace("repos: [billing]\n    depends_on: [refunds]", "repos: [checkout-api, billing]\n    depends_on: [refunds]");

function earlyThenMerged(how: "squash" | "merge" | "rebase", pushedFirst: boolean) {
  expect(REPORTING_IN_BOTH).not.toBe(DEPENDENCIES);
  const taken = refundsTakenInClone(undefined, REPORTING_IN_BOTH);
  codeGenerated(taken.alice, taken.record);
  expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
  git(taken.home.dir, ["fetch", "-q", "origin"]);
  const dana = withTools(cloneOf(taken.home.remote, "dana"));
  for (const [name, host] of Object.entries(taken.hosts)) cloneCode(host, dana, name, "dana");
  const took = takeIn("data", ["reporting", ...planFrom(taken.home), "--early"], dana);
  expect(took.status, took.out).toBe(0);
  const intents = join(dana, "aidlc", "spaces", "data", "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-reporting"))!);
  writeFileSync(join(dana, "billing", "report.ts"), "export const report = 1;\n");
  if (pushedFirst) {
    const stage = join(record, "construction", "reporting", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"),
      `${JSON.stringify({ stage: "code-generation", unit: "reporting", version: 1, writes: [{ repo: "billing", path: "report.ts" }] })}\n`);
    finishBuild(record);
    const pushed = run(UNIT, ["push"], dana);
    expect(pushed.status, pushed.out).toBe(0);
  }
  for (const host of Object.values(taken.hosts)) mergeOnHost(host, "refunds", how);
  next(taken.home.dir);
  expect(planWordAt(taken.home, "refunds")).toMatchObject({ done: true });
  git(dana, ["fetch", "-q", "origin"]);
  return { ...taken, dana, record };
}

// The looks at a code repo's main a step ran (an ls-remote, and a fetch when it moved), from git's own trace.
function mainLooks(trace: string): number {
  return existsSync(trace)
    ? readFileSync(trace, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
      .filter((argv) => (argv.includes("ls-remote") || argv.includes("fetch")) && argv.at(-1) === "main").length
    : 0;
}

function traced(): { trace: string; env: NodeJS.ProcessEnv } {
  const trace = join(tempDir("trace"), "trace2.json");
  return { trace, env: { ...ENV, GIT_TRACE2_EVENT: trace } };
}

const MOVE = "refunds is merged into main. Do you want me to move reporting onto main now?";
const WHY = " I'd move it now, so reporting is built on what is merged instead of refunds's branch.";

describe("a Unit started early whose dependency merged: the move onto main is offered once, in each merge style", () => {
  for (const how of ["squash", "merge", "rebase"] as const) {
    test(`not pushed yet, ${how}: taken, reporting is on main with its work kept, and the next step is the build's own`, () => {
      const { dana } = earlyThenMerged(how, false);
      const ask = next(dana, ENV);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
      expect(ask.question).toBe(`${MOVE}${WHY}`);
      const after = movesOn(dana, ENV, ask, choice(ask, "Move reporting onto main"));
      expect(after.ask_type ?? null, JSON.stringify(after)).not.toBe("unit-move-onto");
      for (const repo of ["billing", "checkout-api"]) {
        expect(git(join(dana, repo), ["rev-parse", "reporting"]), repo).toBe(git(join(dana, repo), ["rev-parse", "origin/main"]));
      }
      expect(readFileSync(join(dana, "billing", "report.ts"), "utf-8")).toBe("export const report = 1;\n");
    });

    test(`pushed already, ${how}: the question says the next push asks whether to replace its branch; not now moves on, and the move moves only reporting's own commits`, () => {
      const { dana } = earlyThenMerged(how, true);
      const ask = next(dana, ENV);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
      expect(ask.question).toBe(`${MOVE} reporting is pushed already, so after the move its next push asks you whether to replace ` +
        `the branch it went on or to push a new one.${WHY}`);
      readsAsOffers(ask);
      const after = next(dana, ENV);
      expect(key(after), JSON.stringify(after)).not.toBe(key(ask));
      readsAsOffers(after);
      const moved = runPrinted(dana, ENV, choice(ask, "Move reporting onto main"));
      expect(moved.status, moved.out).toBe(0);
      const billing = join(dana, "billing");
      expect(git(billing, ["merge-base", "--is-ancestor", "origin/main", "reporting"]) === "").toBe(true);
      const own = git(billing, ["log", "--format=%s", "origin/main..reporting"]).split("\n");
      expect(own).toHaveLength(1);
      expect(own[0]).toStartWith("reporting: ");
      expect(next(dana, ENV).ask_type ?? null).not.toBe("unit-move-onto");
    });
  }

  test("a move from the branch the push line sent them back to says where they are now and the way back, in the push's words", () => {
    const { dana } = earlyThenMerged("squash", true);
    for (const repo of ["billing", "checkout-api"]) git(join(dana, repo), ["switch", "-q", "main"]);
    const ask = next(dana, ENV);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
    const moved = runPrinted(dana, ENV, choice(ask, "Move reporting onto main"));
    expect(moved.status, moved.out).toBe(0);
    expect(String((JSON.parse(moved.out) as { notice?: string }).notice)).toBe(
      "reporting is on main now in checkout-api and billing, with its own commits on top. Nothing is pushed. " +
        "You're on reporting now in checkout-api and billing. Switch back to main any time.",
    );
    expect(git(join(dana, "billing"), ["branch", "--show-current"])).toBe("reporting");
  });

  test("a move git refused for their own change is offered again once their tree is clean, and then goes", () => {
    const { dana } = earlyThenMerged("squash", true);
    const billing = join(dana, "billing");
    writeFileSync(join(billing, "README.md"), "# billing\n\nmine\n");
    const ask = next(dana, ENV);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
    const refused = runPrinted(dana, ENV, choice(ask, "Move reporting onto main"));
    expect(refused.status).not.toBe(0);
    // While their change is in the way the move is not offered, and no step looks at main for it; once it is not,
    // it is, once, looking only in the repo that has not moved yet.
    const dirty = traced();
    expect(next(dana, dirty.env).ask_type ?? null).not.toBe("unit-move-onto");
    expect(next(dana, dirty.env).ask_type ?? null).not.toBe("unit-move-onto");
    expect(mainLooks(dirty.trace)).toBe(0);
    git(billing, ["checkout", "--", "README.md"]);
    const clean = traced();
    const again = next(dana, clean.env);
    expect(again.ask_type, JSON.stringify(again)).toBe("unit-move-onto");
    expect(mainLooks(clean.trace)).toBe(1);
    movesOn(dana, ENV, again, choice(again, "Move reporting onto main"));
    expect(git(billing, ["merge-base", "--is-ancestor", "origin/main", "reporting"]) === "").toBe(true);
  });

  for (const from of ["reporting", "main"] as const) {
    test(`a move git stops on a conflict, from ${from}: git's words, the move undone there at once, and the repo before it stays moved`, () => {
      const { dana, hosts } = earlyThenMerged("squash", true);
      for (const repo of ["billing", "checkout-api"]) git(join(dana, repo), ["switch", "-q", from]);
      const billing = join(dana, "billing");
      const before = git(billing, ["rev-parse", "reporting"]);
      // A teammate's report.ts lands on main in billing meanwhile.
      const parent = tempDir("teammate");
      const other = join(parent, "billing");
      git(parent, ["clone", "-q", hosts.billing, other]);
      git(other, ["config", "user.name", "sam"]);
      git(other, ["config", "user.email", "sam@example.test"]);
      writeFileSync(join(other, "report.ts"), "export const report = 2;\n");
      git(other, ["add", "report.ts"]);
      git(other, ["commit", "-q", "-m", "sam's report"]);
      git(other, ["push", "-q", "origin", "main"]);
      const ask = next(dana, ENV);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
      const moved = runPrinted(dana, ENV, choice(ask, "Move reporting onto main"));
      expect(moved.status).not.toBe(0);
      const error = String((JSON.parse(moved.out) as { error?: string }).error);
      expect(error).toStartWith('reporting could not be moved onto main in billing. Git says: "could not apply ');
      expect(error).toEndWith('". I undid the move there, so reporting is where it was in billing. In checkout-api it is on main now.' +
        (from === "main" ? " You're on reporting now in checkout-api and billing. Switch back to main any time." : ""));
      // Nothing is left half done there: no rebase under way, reporting as it was, and the move is not asked again.
      expect(["rebase-merge", "rebase-apply"].some((name) => existsSync(join(billing, ".git", name)))).toBe(false);
      expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
      expect(git(billing, ["rev-parse", "reporting"])).toBe(before);
      expect(next(dana, ENV).ask_type ?? null).not.toBe("unit-move-onto");
    });
  }

  test("a rebase of the person's own under way where the move goes: nothing is run there, they hear how to finish it or put it aside, and the move is offered again once it is done", () => {
    const { dana } = earlyThenMerged("squash", true);
    const billing = join(dana, "billing");
    // Their own rebase, stopped on a conflict of theirs: two branches of their own changing one file.
    for (const [branch, text] of [["mine-a", "a"], ["mine-b", "b"]] as const) {
      git(billing, ["switch", "-q", "-c", branch, "main"]);
      writeFileSync(join(billing, "notes.md"), `${text}\n`);
      git(billing, ["add", "notes.md"]);
      git(billing, ["commit", "-q", "-m", branch]);
    }
    expect(spawnSync("git", ["rebase", "mine-a"], { cwd: billing, encoding: "utf-8", env: GIT_ENV }).status).not.toBe(0);
    const theirs = () => existsSync(join(billing, ".git", "rebase-merge"));
    expect(theirs()).toBe(true);
    const ask = next(dana, ENV);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-move-onto");
    const moved = runPrinted(dana, ENV, choice(ask, "Move reporting onto main"));
    expect(moved.status).not.toBe(0);
    const error = String((JSON.parse(moved.out) as { error?: string }).error);
    expect(error).toStartWith("billing is in the middle of a rebase, so reporting was not moved there. Finish it (git rebase --continue) " +
      "or take it back out (git rebase --abort), then I can move reporting.");
    expect(error).toEndWith(" In checkout-api it is on main now.");
    // Their rebase is as they left it.
    expect(theirs()).toBe(true);
    expect(git(billing, ["status", "--porcelain"])).toContain("notes.md");
    // They put it aside themselves: the move is offered again.
    git(billing, ["rebase", "--abort"]);
    const again = next(dana, ENV);
    expect(again.ask_type, JSON.stringify(again)).toBe("unit-move-onto");
  });
});

describe("a print with no offers reads as it did before the teams' steps became prints", () => {
  test("a plan named alone on a fresh workspace: the same fields and the same words", () => {
    const proj = createTestProject();
    try {
      removeWorkspaceRecord(proj);
      const ran = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"), "next", "--project-dir", proj, "--scope", "bugfix"],
        { cwd: proj, encoding: "utf-8", env: ENV });
      const step = JSON.parse(ran.stdout.trim()) as Step;
      const orchestrate = /run `(bun (?:--config=\S+ --no-env-file )?\S+aidlc-orchestrate\.ts) next/.exec(String(step.message))?.[1];
      expect(orchestrate, JSON.stringify(step)).toBeDefined();
      expect(JSON.stringify(step).replaceAll(orchestrate!, "<orchestrate>")).toBe(JSON.stringify({
        narration: "I'll use the bugfix plan. What should I work on? Tell me in your own words and I'll start it.",
        message: "The person picked the `bugfix` plan and has not said what the work is for, so nothing is created yet. " +
          "Say the line above, then wait: when they say what to work on, run `<orchestrate> next --scope bugfix -- <their words>` " +
          "with their words as one shell-safe argument, and follow what it returns: it starts the work.",
        kind: "print",
      }));
    } finally {
      cleanupTestProject(proj);
    }
  });
});

describe("the take's own line reaches the person with the build's next step, once", () => {
  test("a teammate takes from the offer in their chat: the line comes with the next step, never only in the take's output, and never twice", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    sharePlan(home);
    const bob = withTools(cloneOf(home.remote, "bob"));
    for (const [name, host] of Object.entries(hosts)) cloneCode(host, bob, name, "bob");
    inSpace(bob, "payments");
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "bob-chat" };
    const offer = next(bob, chat);
    expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
    const took = runPrinted(bob, chat, choice(offer, "Start refunds"));
    expect(took.status, took.out).toBe(0);
    const line = new RegExp("^refunds is yours\\. You build it in the payments space under your team's rules, from what the lead " +
      "approved\\. lead last changed the plan on \\d{1,2} [A-Z][a-z]{2}\\. If it is not yours to build, tell me and I will hand it back\\.$");
    expect(JSON.parse(took.out.trim().split("\n").at(-1)!).notice, took.out).toBeUndefined();
    const step = next(bob, chat);
    expect(((step.change_notices ?? []) as string[]).some((said) => line.test(said)), JSON.stringify(step)).toBe(true);
    expect(JSON.stringify(next(bob, chat))).not.toContain("is yours");
  });
});
