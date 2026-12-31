// covers: function:jumpIsPersonsMove, function:turnKeptSinceFinished, function:standingPersonTurn, hook:aidlc-plan-approval-guard, hook:aidlc-record-human-turn, function:changeAsked, function:keptSinceFinished
//
// #3608, told in t-scope-run-redo-after-done, on classic work built Unit by Unit
// that finished at Code Generation (the stages it skips are in
// tests/harness/redo-after-done.ts): a Unit's change the person
// asks for after the finish keeps their words, and a redo of every Unit after
// the finish asks each Unit's plan once, with no refusal on the way.

import { afterAll, describe, expect, test } from "bun:test";
import { CLASSIC_SKIP } from "../harness/redo-after-done.ts";
import { auditEvents, cleanupScopeProjects, field, runScope, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupScopeProjects);

describe("a redo of Code Generation after a bugfix finished there", () => {
  // A change the person asks for one Unit after the finish is kept in their
  // own words, every message of theirs since the finish in this chat, with the
  // messages they came in, as a change at a gate is.
  test.each(["strict", "relaxed", "off"] as const)("Guard Policy %s, Units built one at a time: a Unit's change after the finish keeps the person's words", (policy) => {
    const run = runScope("classic", { units: ["core", "extra"], flags: [...CLASSIC_SKIP, "--guard-policy", policy] });
    const { host, person, agent, proj } = run;
    expect(run.final.kind).toBe("done");
    host.fullHost = true;
    const words = "Change the slug code so it keeps its dashes.";
    person.say(words);
    // The agent asks which Unit; the person's answer is the second message, a
    // moment later (the message record keeps whole seconds).
    Bun.sleepSync(1100);
    person.say("core");
    const print = agent.next("--stage", "code-generation", "--unit", "core", "--change");
    const reopen = /`(bun (?:--config=\S+ --no-env-file )?\.claude\/tools\/aidlc-jump\.ts reopen [^`]+--via change[^`]*)`/.exec(String(print.message ?? ""))?.[1];
    expect(reopen, JSON.stringify(print)).toBeDefined();
    const ran = host.bash(reopen as string);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    const change = auditEvents(proj).filter((row) => row.event === "GATE_REJECTED").at(-1);
    // The record keeps a newline in a field as \n, as a gate's Request Changes row does.
    expect(field(change?.block ?? "", "Feedback")).toBe(`${words}\\ncore`);
    expect(field(change?.block ?? "", "Message Id")).not.toBeNull();
    expect((field(change?.block ?? "", "Message Ids") ?? "").split(",")).toHaveLength(2);
    expect(host.refusals).toEqual([]);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("Units built one at a time: a redo of every Unit after the finish asks each Unit's plan once", () => {
    const run = runScope("classic", { units: ["core", "extra"], flags: CLASSIC_SKIP });
    const { host, person, agent, proj } = run;
    expect(run.final.kind).toBe("done");
    host.fullHost = true;
    const asked = agent.asked.length;
    person.say("Redo code generation for every unit.");
    const print = agent.next("--stage", "code-generation", "--every-unit");
    const jump = /`(bun (?:--config=\S+ --no-env-file )?\.claude\/tools\/aidlc-jump\.ts (?:reopen|execute) [^`]+)`/.exec(String(print.message ?? ""))?.[1];
    expect(jump, JSON.stringify(print)).toBeDefined();
    const ran = host.bash(jump as string);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(agent.drive(agent.next()).kind).toBe("done");
    expect(host.refusals).toEqual([]);
    const plans = agent.asked.slice(asked).filter((q) => q.what === "plan approval").map((q) => q.unit).sort();
    expect(plans).toEqual(["core", "extra"]);
    expect(auditEvents(proj).filter((row) => row.event === "PLAN_APPROVAL_BLOCKED")).toHaveLength(0);
  }, SCOPE_RUN_TIMEOUT_MS);
});
