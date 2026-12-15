// covers: function:jumpIsPersonsMove, function:turnKeptSinceFinished, function:standingPersonTurn, hook:aidlc-plan-approval-guard, hook:aidlc-record-human-turn, scope:bugfix, function:reconstructTimeline, function:keptSinceFinished, function:backInFlight, subcommand:aidlc-utility:doctor
//
// #3608, driven with no model through the real engine and hooks
// (tests/harness/scope-run.ts): a bugfix with the stages after Code Generation
// skipped runs to done, so the work finishes at Code Generation. The person
// then asks in their own words to redo it. The jump `next --stage` names goes
// through the plan-approval guard, the code plan is asked about once, and the
// redone build runs to its gate and back to done, with no refusal on the way;
// a file the person asks for after the finish is written. On work built Unit
// by Unit a Unit's redo after the finish runs for that Unit only, and doctor
// reads it as a run. While a redo runs the work list says the work is in
// flight. A Unit's change after the finish and a redo of every Unit are
// t-scope-run-redo-after-done-unit-change-and-every-unit, and the helpers of
// both are tests/harness/redo-after-done.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { CLASSIC_SKIP, listed, SKIP } from "../harness/redo-after-done.ts";
import { auditEvents, cleanupScopeProjects, runScope, SCOPE_RUN_TIMEOUT_MS, ScopeRunRefused } from "../harness/scope-run.ts";

afterAll(cleanupScopeProjects);

describe("a redo of Code Generation after a bugfix finished there", () => {
  test.each(["strict", "off"] as const)("Guard Policy %s: the person's redo runs, its plan is asked once, and the work is done again", (policy) => {
    const run = runScope("bugfix", { flags: [...SKIP, "--guard-policy", policy] });
    const { host, person, agent, proj } = run;
    expect(run.final.kind).toBe("done");
    const finishedRows = auditEvents(proj).filter((row) => row.event === "WORKFLOW_COMPLETED").length;
    host.fullHost = true;
    // A change asked for after the finish goes in as past Code Generation.
    person.say("Add a short note file under src, please.");
    host.write("src/after-done-note.ts", "// A note the person asked for after the work finished.\n");
    expect(agent.next().kind).toBe("done");
    const asked = agent.asked.length;
    const redoFrom = auditEvents(proj).length;
    person.say("Can you redo Code Generation? I'd like the code built again.");
    const print = agent.next("--stage", "code-generation");
    const jump = /`(bun (?:--config=\S+ --no-env-file )?\.claude\/tools\/aidlc-jump\.ts execute [^`]+)`/.exec(String(print.message ?? ""))?.[1];
    expect(jump, JSON.stringify(print)).toContain("--direction redo");
    expect(listed(proj)).toBe("complete");
    const ran = host.bash(jump as string);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(listed(proj), "the redo runs, but the work list says the work is complete").toBe("in-flight");
    const final = agent.drive(agent.next());
    expect(final.kind).toBe("done");
    expect(listed(proj)).toBe("complete");
    expect(host.refusals).toEqual([]);
    expect(agent.asked.slice(asked).filter((q) => q.what === "plan approval")).toHaveLength(1);
    const rows = auditEvents(proj);
    expect(rows.slice(redoFrom).filter((row) => row.event === "STAGE_JUMPED")).toHaveLength(1);
    expect(rows.filter((row) => row.event === "PLAN_APPROVAL_BLOCKED")).toHaveLength(0);
    expect(rows.filter((row) => row.event === "WORKFLOW_COMPLETED").length).toBe(finishedRows + 1);
  }, SCOPE_RUN_TIMEOUT_MS);

  test.each(["strict", "relaxed", "off"] as const)("Guard Policy %s, Units built one at a time: a Unit's redo after the finish runs for that Unit only, its plan asked once", (policy) => {
    const run = runScope("classic", { units: ["core", "extra"], flags: [...CLASSIC_SKIP, "--guard-policy", policy] });
    const { host, person, agent, proj } = run;
    expect(run.final.kind).toBe("done");
    const finishedRows = auditEvents(proj).filter((row) => row.event === "WORKFLOW_COMPLETED").length;
    host.fullHost = true;
    const print = agent.next("--stage", "code-generation", "--unit", "core");
    const reopen = /`(bun (?:--config=\S+ --no-env-file )?\.claude\/tools\/aidlc-jump\.ts reopen [^`]+)`/.exec(String(print.message ?? ""))?.[1];
    expect(reopen, JSON.stringify(print)).toBeDefined();
    // The agent's own reopen waits for the person, and says so.
    let refused = "";
    try {
      host.bash(reopen as string);
    } catch (error) {
      refused = error instanceof ScopeRunRefused ? error.refusal : String(error);
    }
    expect(refused).toContain("runs once the person asks for it");
    const refusals = host.refusals.length;
    const asked = agent.asked.length;
    person.say("Redo code generation for the core unit.");
    const ran = host.bash(reopen as string);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    // While core redoes its step, the work list says it is in flight, and
    // doctor reads a reopened run, not a lost state write whose fix would end
    // the redo.
    expect(listed(proj), "the redo runs, but the work list says the work is complete").toBe("in-flight");
    const doctor = host.bash(`${host.bunWords().join(" ")} .claude/tools/aidlc-utility.ts doctor`);
    expect(doctor.stdout, "doctor read the reopen as drift").not.toContain("State/audit drift");
    expect(doctor.stdout).not.toContain("set Status=Completed");
    const final = agent.drive(agent.next());
    expect(final.kind).toBe("done");
    expect(host.refusals.slice(refusals)).toEqual([]);
    expect(listed(proj)).toBe("complete");
    const plans = agent.asked.slice(asked).filter((q) => q.what === "plan approval");
    expect(plans.map((q) => q.unit)).toEqual(["core"]);
    expect(auditEvents(proj).filter((row) => row.event === "WORKFLOW_COMPLETED").length).toBe(finishedRows + 1);
  }, SCOPE_RUN_TIMEOUT_MS);
});
