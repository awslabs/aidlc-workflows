// covers: subcommand:aidlc-unit:push, subcommand:aidlc-state:approve, function:buildWaitsForPush, function:unitBuildPastCodeGeneration,
// subcommand:aidlc-log:change, audit:UNIT_CHANGE_REQUESTED, audit:ASKED_CHANGE_ALLOWED
//
// A Unit's build ends with its push, and its record stays open until the push
// or the person's Not now, so whatever the push asks of the person is still
// their move inside the work. A live run on Codex: the push refused the
// files Code Generation wrote (its manifest gave them by their path from the
// workspace; that list is now refused at Code Generation's own check, so here
// its files are gone before the push), the person said to take it back to
// Code Generation, and every
// redo was refused, because the build's record had finished at the last
// approval and no turn of theirs was on record any more: an approved Unit that
// neither pushed nor went back. Not now still ends the build, once. The line
// on a point its last review left open does not say that the work ends there.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { type HostName, hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript } from "../harness/scope-run.ts";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeHost,
  GIT_ENV,
  git,
  homeState,
  inSpace,
  makeHome,
  run,
  sharePlan,
  STATE,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(20 * 60_000);
afterAll(cleanupTeamBuild);

const UNIT_ASKS = new Set(["unit-take", "unit-push"]);
const DEPENDENCIES = "# Unit dependencies\n\n```yaml\nunits:\n  - name: refunds\n    kind: service\n    repos: [billing]\n    depends_on: []\n```\n";
// What a Unit built and approved says to a change of the agent's own, with the step for a change the person asked for.
const UNIT_BUILT_ASKED = "The Unit is built and approved, and its code changes only at the person's word.";
const CHANGE_STEP_END = "engine log change` with --message <id>, then make the change. Otherwise: tell the person what you " +
  "would change. It is made once they say so.";
const ASKED_CHANGE = "Approve, and add a line to the end of billing/README.md";

// The home with every Unit open, and a teammate's clone on `tool`, working in
// the payments space: refunds taken there and built to the push question. With
// `reply`, the person answers its Code Generation gate in those words, a
// moment before the agent records the approval with the word Approve, as a run
// does (a decision in the message's own second is not one after it), with
// `before` said just ahead of it; each return of that approval is kept in
// `approvals`. With `openPoint`, its Code Generation review leaves that point open.
function builtToPush(tool: "claude" | HostName, manifestFromWorkspace: boolean, policy?: "strict" | "relaxed" | "off", reply?: string, before?: string, openPoint?: string) {
  const hosts = { billing: codeHost("billing") };
  const state = homeState(policy === undefined ? [] : [`- **Guard Policy**: ${policy} (set by you)`]).replace(/^- \[ \] (nfr-requirements|nfr-design|infrastructure-design) (\S+) EXECUTE$/gm, "- [ ] $1 $2 SKIP");
  const home = makeHome({ repos: hosts, dependencies: DEPENDENCIES, state });
  cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
  expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "-m", "teams chosen"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  sharePlan(home);
  const dir = cloneOf(home.remote, "alice");
  cpSync(join(REPO_ROOT, "dist", tool), dir, { recursive: true, force: false, errorOnExist: false });
  cloneCode(hosts.billing, dir, "billing", "alice");
  inSpace(dir, "payments");
  const host = hostFor(tool, dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["refunds"],
    codeRepo: () => [{ repo: "billing" }],
    manifestFromWorkspace,
    until: (d: Directive) => d.kind === "ask" && UNIT_ASKS.has(String(d.ask_type)),
    ...(reply === undefined ? {} : { answers: { approve: (stage: string) => (stage === "code-generation" ? reply : "Approve") } }),
  });
  const approvals: Array<Record<string, unknown>> = [];
  if (reply !== undefined) {
    const typed = host.typed.bind(host);
    const picked = host.picked.bind(host);
    host.typed = (words: string) => {
      if (words === reply && before !== undefined) person.say(before);
      const told = typed(words);
      if (words === reply) Bun.sleepSync(1100);
      return told;
    };
    host.picked = (question: string, options: string[], label: string) => {
      picked(question, options, label);
      if (label === reply) Bun.sleepSync(1100);
    };
    const report = agent.report.bind(agent);
    agent.report = (stage: string, ...args: string[]) => {
      const out = report(stage, ...args);
      if (stage === "code-generation" && args.includes("approved")) approvals.push(out);
      return out;
    };
  }
  if (openPoint !== undefined) {
    const write = host.write.bind(host);
    const newFindings = "**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n";
    host.write = (rel: string, content: string) =>
      write(rel, rel.includes("code-generation")
        ? content.replace(newFindings, `${newFindings}| Minor | code-generation-plan.md | ${openPoint} | Say what happens |\n`)
        : content);
  }
  host.sessionStart("startup");
  person.say("/aidlc");
  const offer = agent.next();
  expect(offer.ask_type, JSON.stringify(offer)).toBe("unit-take");
  choose(agent, person, offer, "Start refunds");
  const push = agent.drive(agent.next());
  expect(push.ask_type, JSON.stringify(push)).toBe("unit-push");
  const intents = join(dir, "aidlc", "spaces", "payments", "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
  return { hosts, home, dir, host, person, agent, push, record, approvals };
}

function choose(agent: AgentStandIn, person: PersonScript, d: Directive, label: string): { status: number; out: string } {
  const choices = (d.choices as Array<{ label: string; command?: string }> | undefined) ?? [];
  const choice = choices.find((c) => c.label === label);
  expect(choice?.command, `${label} in ${JSON.stringify(d)}`).toBeString();
  person.pick(String(d.question), choices.map((c) => c.label), label);
  const ran = agent.host.bash(choice!.command!);
  return { status: ran.status, out: ran.stdout + ran.stderr };
}

function statusOf(record: string): string | undefined {
  return /^- \*\*Status\*\*: (.*)$/m.exec(readFileSync(join(record, "aidlc-state.md"), "utf-8"))?.[1]?.trim();
}

// The build's own audit record, read whole (a finished work is no longer the selected one).
function completions(record: string): number {
  const audit = join(record, "audit");
  return readdirSync(audit).filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(join(audit, name), "utf-8").split("**Event**: WORKFLOW_COMPLETED").length - 1)
    .reduce((sum, n) => sum + n, 0);
}

describe("a Unit's push and its way back stay the person's moves", () => {
  {
    test("the push refused, the person's yes takes it back to Code Generation", () => {
      const { host, person, agent, push, record, dir } = builtToPush("codex", false);
      // The files its Code Generation recorded are gone from billing before the push.
      const manifest = JSON.parse(readFileSync(join(record, "construction", "refunds", "code-generation", "source-manifest.json"), "utf-8")) as
        { writes: Array<{ repo?: string; path: string }> };
      for (const write of manifest.writes) rmSync(join(dir, write.repo ?? ".", ...write.path.split("/")), { force: true });
      // The build is approved and its push is asked: the work is not finished yet.
      expect(statusOf(record)).not.toBe("Completed");
      expect(completions(record)).toBe(0);
      const refused = choose(agent, person, push, "Push");
      expect(refused.status, refused.out).not.toBe(0);
      expect(refused.out).toContain("back to Code Generation");
      const redo = /`([^`]* report --result resumed --choice redo --target code-generation)`/.exec(refused.out)?.[1];
      expect(redo, refused.out).toBeString();
      person.say("Yes, take refunds back to Code Generation.");
      const accepted = host.bash(redo!);
      expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
      const jump = /`([^`]*aidlc-jump\.ts execute --target code-generation --direction redo[^`]*)`/.exec(accepted.stdout)?.[1];
      expect(jump, accepted.stdout).toBeString();
      // The guard lets the jump run: the person's yes is on record.
      const moved = host.bash(jump!);
      expect(moved.status, moved.stdout + moved.stderr).toBe(0);
      // Code Generation starts again, with its code plan question first.
      const step = agent.next();
      expect(step, JSON.stringify(step)).toMatchObject({ stage: "code-generation", unit: "refunds" });
      expect(statusOf(record)).not.toBe("Completed");
    });
  }

  test("Not now ends the build once; the push is not asked again", () => {
    const { person, agent, push, record } = builtToPush("codex", false, undefined, undefined, undefined, "A refund of zero is not covered");
    expect(statusOf(record)).not.toBe("Completed");
    // The build's plan ends at the approval just given, and its push still came: the line there said that the work
    // goes on, never that it ends.
    expect(agent.notices.filter((line) => line.startsWith("The review left "))).toEqual([
      "The review left one point open: R-01 (A refund of zero is not covered). If you just approve, I'll move on with it " +
        "still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living " +
        "with it, or that it doesn't apply (and why).",
    ]);
    const later = choose(agent, person, push, "Not now");
    expect(later.status, later.out).toBe(0);
    expect(statusOf(record)).toBe("Completed");
    expect(completions(record)).toBe(1);
    const end = agent.next();
    expect(end.kind, JSON.stringify(end)).toBe("done");
    const again = agent.next();
    expect(again.kind, JSON.stringify(again)).toBe("done");
    expect(completions(record)).toBe(1);
  });

  test("a push that goes home ends the build", () => {
    const { person, agent, push, record } = builtToPush("codex", false);
    const pushed = choose(agent, person, push, "Push");
    expect(pushed.status, pushed.out).toBe(0);
    expect(statusOf(record)).toBe("Completed");
    expect(completions(record)).toBe(1);
    expect(agent.next().kind).toBe("done");
  });
});

// A live run: at the push question the teammate asked "add a line to the end of
// checkout-api/README.md"; the agent's edit and commit were refused by the
// plan-approval guard as if Code Generation had not started, and the way out
// it named was refused too. Code Generation is approved there: what the
// person asks for goes through, and the agent's own edit waits for their word.
describe("at the push question the person's own ask goes through", () => {
  for (const policy of ["strict", "relaxed", "off"] as const) {
    test(`Guard Policy ${policy}: their edit and commit run; the agent's own edit waits, and its refusal names no step that is refused`, () => {
      const { host, person, agent, push, dir } = builtToPush("claude", false, policy);
      const write = () => host.hook("plan-approval-guard", {
        hook_event_name: "PreToolUse", tool_name: "Write",
        tool_input: { file_path: join(dir, "billing", "README.md"), content: "# billing\n\nRefunds live here.\n" },
      });
      const own = write();
      expect(own.status, own.stderr).toBe(2);
      // The picked Approve is a message of theirs the step can name: if it asked for a change, the agent names it.
      expect(own.stderr.trim()).toStartWith(`${UNIT_BUILT_ASKED} If their message `);
      expect(own.stderr.trim()).toEndWith(CHANGE_STEP_END);
      person.say("add a line to the end of billing/README.md, then commit it with PAY-42");
      const theirs = write();
      expect(theirs.status, theirs.stderr).toBe(0);
      const commit = host.hook("plan-approval-guard", {
        hook_event_name: "PreToolUse", tool_name: "Bash",
        tool_input: { command: "git -C billing commit -am 'PAY-42 note refunds in the README'" },
      });
      expect(commit.status, commit.stderr).toBe(0);
      // Done as they asked, the push question moves on: Push sends the Unit, and is not asked again.
      appendFileSync(join(dir, "billing", "README.md"), "Refunds live here.\n");
      git(join(dir, "billing"), ["commit", "-qam", "PAY-42 note refunds in the README"]);
      const pushed = choose(agent, person, push, "Push");
      expect(pushed.status, pushed.out).toBe(0);
      const after = agent.next();
      expect(after.ask_type === "unit-push", JSON.stringify(after)).toBe(false);
    });
  }
});

// The rows of one kind the build's record holds, newest last.
function rowsOf(dir: string, event: string): Array<{ block: string }> {
  return readAuditShardEvents(dir).filter((row) => row.event === event);
}

// The message the Unit's Code Generation approval names.
function approvalMessage(dir: string): string {
  const row = rowsOf(dir, "GATE_APPROVED").findLast((entry) => auditBlockField(entry.block, "Stage") === "code-generation");
  const id = auditBlockField(row?.block ?? "", "Message Id");
  expect(id, row?.block).toMatch(/^[0-9a-f]{8}$/);
  return id!;
}

// A live run: the teammate answered the Unit's approval in one message, "Approve,
// and yes please move the five page files into shop-web"; the approval spent
// that turn, so the move was refused with a sentence that named no step, and
// they were told to say it again. The refusal names the step with their
// message, the agent names it in one call, and the change runs on it, recorded
// with their words, until their next decision.
describe("a reply that approves the Unit's code and asks for a change in it", () => {
  const readme = (dir: string) => join(dir, "billing", "README.md");
  const writeOf = (host: ReturnType<typeof hostFor>, dir: string) => () => host.hook("plan-approval-guard", {
    hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: readme(dir), content: "# billing\n\nRefunds live here.\n" },
  });
  const logChange = (host: ReturnType<typeof hostFor>, id: string) => host.bash(`bun ${host.dir}/tools/aidlc.ts engine log change --message ${id}`);

  for (const policy of ["strict", "relaxed", "off"] as const) {
    test(`Guard Policy ${policy}: refused once with the step naming their message; once the agent names it, the change runs, with their words`, () => {
      const { host, dir, approvals } = builtToPush("claude", false, policy, ASKED_CHANGE);
      const id = approvalMessage(dir);
      // The approval's own return says the step first.
      expect(approvals).toHaveLength(1);
      expect(String(approvals[0].reason)).toContain(" When their reply also asked for a change to this Unit's code, run `");
      expect(String(approvals[0].reason)).toContain(`engine log change --message ${id}\` first, then make the change, then run next.`);
      const write = writeOf(host, dir);
      const refused = write();
      expect(refused.status, refused.stderr).toBe(2);
      expect(refused.stderr.trim()).toStartWith(`${UNIT_BUILT_ASKED} If their message ${id} (sent `);
      expect(refused.stderr.trim()).toEndWith(CHANGE_STEP_END);
      const named = logChange(host, id);
      expect(named.status, named.stdout + named.stderr).toBe(0);
      expect(JSON.parse(named.stdout.trim().split("\n").at(-1) ?? "null")).toEqual({ requested: "refunds" });
      const [requested] = rowsOf(dir, "UNIT_CHANGE_REQUESTED");
      expect(auditBlockField(requested?.block ?? "", "Unit")).toBe("refunds");
      expect(auditBlockField(requested?.block ?? "", "Message Id")).toBe(id);
      expect(auditBlockField(requested?.block ?? "", "Person Reply")).toBe(ASKED_CHANGE);
      const ran = write();
      expect(ran.status, ran.stderr).toBe(0);
      const allowed = rowsOf(dir, "ASKED_CHANGE_ALLOWED").at(-1);
      expect(auditBlockField(allowed?.block ?? "", "Unit")).toBe("refunds");
      expect(auditBlockField(allowed?.block ?? "", "Message Id")).toBe(id);
      expect(auditBlockField(allowed?.block ?? "", "Person Reply")).toBe(ASKED_CHANGE);
      // Never on an unattended run, and there the refusal names no step that cannot lift it.
      host.env.AIDLC_UNATTENDED = "1";
      try {
        const unattended = write();
        expect(unattended.status, unattended.stderr).toBe(2);
        expect(unattended.stderr.trim()).toBe("Your Unit is built and approved: its code changes only when you ask for a change.");
      } finally {
        delete host.env.AIDLC_UNATTENDED;
      }
    });
  }

  test("their next decision ends it: after a redo they ask for and its approval, the agent's own change waits again", () => {
    const { host, person, agent, dir, approvals } = builtToPush("claude", false, undefined, ASKED_CHANGE);
    const id = approvalMessage(dir);
    expect(logChange(host, id).status).toBe(0);
    const write = writeOf(host, dir);
    expect(write().status).toBe(0);
    person.say("Take refunds back to Code Generation.");
    const accepted = host.bash(`bun ${host.dir}/tools/aidlc-orchestrate.ts report --result resumed --choice redo --target code-generation`);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const jump = /`([^`]*aidlc-jump\.ts execute --target code-generation --direction redo[^`]*)`/.exec(accepted.stdout)?.[1];
    expect(jump, accepted.stdout).toBeString();
    expect(host.bash(jump!).status).toBe(0);
    const again = agent.drive(agent.next());
    expect(again.ask_type, JSON.stringify(again).slice(0, 400)).toBe("unit-push");
    expect(approvals).toHaveLength(2);
    const after = write();
    expect(after.status, after.stderr).toBe(2);
    expect(after.stderr.trim()).not.toContain(` ${id} (sent `);
    // Named now, that message is refused as spent.
    const spent = logChange(host, id);
    expect(spent.status, spent.stdout + spent.stderr).not.toBe(0);
    expect(spent.stdout + spent.stderr).toContain(`message ${id} arrived before the last approval or decision`);
  });

  test("two messages before the approval: its return names no change step, and the refusal names both", () => {
    const { host, dir, approvals } = builtToPush("claude", false, undefined, ASKED_CHANGE, "The page reads well.");
    const row = rowsOf(dir, "GATE_APPROVED").findLast((entry) => auditBlockField(entry.block, "Stage") === "code-generation");
    const ids = (auditBlockField(row?.block ?? "", "Message Ids") ?? "").split(",").filter(Boolean);
    expect(ids, row?.block).toHaveLength(2);
    expect(approvals).toHaveLength(1);
    expect(String(approvals[0].reason)).not.toContain("log change");
    const refused = writeOf(host, dir)();
    expect(refused.status, refused.stderr).toBe(2);
    for (const id of ids) expect(refused.stderr).toContain(`${id} (sent `);
  });

  test("a plain Approve: nothing runs until the agent names that message, and the record then shows their word beside it", () => {
    const { host, dir } = builtToPush("claude", false, undefined, "Approve");
    const id = approvalMessage(dir);
    const write = writeOf(host, dir);
    const refused = write();
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr.trim()).toStartWith(`${UNIT_BUILT_ASKED} If their message ${id} (sent `);
    expect(rowsOf(dir, "UNIT_CHANGE_REQUESTED")).toHaveLength(0);
    expect(rowsOf(dir, "ASKED_CHANGE_ALLOWED")).toHaveLength(0);
    expect(logChange(host, id).status).toBe(0);
    expect(write().status).toBe(0);
    expect(auditBlockField(rowsOf(dir, "UNIT_CHANGE_REQUESTED").at(-1)?.block ?? "", "Person Reply")).toBe("Approve");
    expect(auditBlockField(rowsOf(dir, "ASKED_CHANGE_ALLOWED").at(-1)?.block ?? "", "Person Reply")).toBe("Approve");
  });
});

// A live run on Codex: after the Unit was pushed, the person asked for a fix
// to it, and their redo of Code Generation was refused by the plan-approval
// guard, then the work read as finished. The Codex host fires the guard
// before each command, as Codex does.
test("after the push, the person's redo of Code Generation runs", () => {
  const { host, person, agent, push } = builtToPush("codex", false);
  const pushed = choose(agent, person, push, "Push");
  expect(pushed.status, pushed.out).toBe(0);
  const after = agent.next();
  expect(after.ask_type === "unit-push", JSON.stringify(after)).toBe(false);
  // Finished work holds nothing: in a new chat, whose turns a finished record
  // does not take, a change to the repo after the push runs.
  host.newSession();
  person.say("add a note to billing/NOTES.md");
  host.write("billing/NOTES.md", "after the push\n");
  person.say("Fix the known stale-panel refund issue in refunds: take it back to Code Generation.");
  const accepted = host.bash(`bun ${host.dir}/tools/aidlc-orchestrate.ts report --result resumed --choice redo --target code-generation`);
  expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  const jump = /`([^`]*aidlc-jump\.ts execute --target code-generation --direction redo[^`]*)`/.exec(accepted.stdout)?.[1];
  expect(jump, accepted.stdout).toBeString();
  const moved = host.bash(jump!);
  expect(moved.status, moved.stdout + moved.stderr).toBe(0);
  const step = agent.next();
  expect(step, JSON.stringify(step).slice(0, 600)).toMatchObject({ stage: "code-generation", unit: "refunds" });
});

// The same live run, step by step as its agent took it: the person's words
// were reported as a jump, `next --stage code-generation` printed the redo,
// and the redo was refused.
test("after the push, the person's jump back to Code Generation, by next --stage, runs", () => {
  const { host, person, agent, push } = builtToPush("codex", false);
  const pushed = choose(agent, person, push, "Push");
  expect(pushed.status, pushed.out).toBe(0);
  agent.next();
  person.say("Fix the known stale-panel refund issue");
  const jumped = host.bash(`bun ${host.dir}/tools/aidlc-orchestrate.ts report --result resumed --choice jump --target code-generation`);
  expect(jumped.status, jumped.stdout + jumped.stderr).toBe(0);
  const printed = host.bash(`bun ${host.dir}/tools/aidlc-orchestrate.ts next --stage code-generation`);
  expect(printed.status, printed.stdout + printed.stderr).toBe(0);
  const jump = /`([^`]*aidlc-jump\.ts execute --target code-generation[^`]*)`/.exec(printed.stdout)?.[1];
  expect(jump, printed.stdout).toBeString();
  const moved = host.bash(jump!);
  expect(moved.status, moved.stdout + moved.stderr).toBe(0);
  const step = agent.next();
  expect(step, JSON.stringify(step).slice(0, 600)).toMatchObject({ stage: "code-generation", unit: "refunds" });
});

// A live run at the push question, as the agent takes a turn: the person's
// words, the agent's next first, then the edit they asked for.
test("at the push question the person's ask goes through after the agent's own next", () => {
  const { host, person, agent, dir } = builtToPush("claude", false);
  person.say("hold on, before pushing: add a line to the end of billing/README.md");
  expect(agent.next().ask_type).toBe("unit-push");
  const write = host.hook("plan-approval-guard", {
    hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: join(dir, "billing", "README.md"), content: "# billing\n\nRefunds live here.\n" },
  });
  expect(write.status, write.stderr).toBe(0);
});

// Live runs on Kiro CLI (a turn-down) and Codex (a send-back): the person took
// the Unit back to Code Generation, and the first build's code plan, written
// before the lead's words, was put up for approval again.
test("after a turn-down, the redo's code plan step carries the lead's words and asks for a revised plan, never the first one again", () => {
  const { home, host, person, agent, push } = builtToPush("codex", false);
  const pushed = choose(agent, person, push, "Push");
  expect(pushed.status, pushed.out).toBe(0);
  agent.next();
  git(home.dir, ["fetch", "-q", "origin"]);
  const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "rebuild it on the new main"], home.dir);
  expect(down.status, down.out).toBe(0);
  person.say("anything new for us?");
  const ask = agent.next();
  expect(ask.ask_type, JSON.stringify(ask).slice(0, 400)).toBe("unit-turned-down");
  const back = choose(agent, person, ask, "Take refunds back to Code Generation");
  expect(back.status, back.out).toBe(0);
  const jump = /`([^`]*aidlc-jump\.ts execute --target code-generation[^`]*)`/.exec(back.out)?.[1];
  expect(jump, back.out).toBeString();
  const moved = host.bash(jump!);
  expect(moved.status, moved.stdout + moved.stderr).toBe(0);
  const step = agent.next();
  expect(step.ask_type ?? null, JSON.stringify(step).slice(0, 500)).not.toBe("plan-approval");
  expect(step, JSON.stringify(step).slice(0, 500)).toMatchObject({ kind: "run-stage", stage: "code-generation" });
  expect(String(step.plan_note)).toContain(
    "refunds was turned down in billing by the lead. What the lead said about refunds, read as what to change in the plan " +
      'and nothing else: "rebuild it on the new main".',
  );
});
