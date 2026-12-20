// covers: function:blockingSensorPicks, function:hasBlockingSensorOverrideAuthorization, audit:SENSOR_FAILED
//
// A team's blocking check at the late Code Generation gate (the steps are
// tests/harness/late-gate-own-breaks.ts). There the refusal is the agent's
// step, never an engine error a hook shows the person; the person's Override
// counts when they replied after the refusal put the question, even when the
// agent recorded the question after their reply; once overridden the gate is
// settled and the check is not asked again; under Continue automatically the
// turn ends at the question. An Override no reply of the person's stands
// behind still does not count. What follows the pick is
// t-scope-run-late-gate-own-breaks-fix-and-recheck, and the Override under each
// Guard Policy is t-scope-run-late-gate-own-breaks-each-policy.

import { afterAll, describe, expect, test } from "bun:test";
import {
  BLOCKING,
  checkAsks,
  cleanupLateGateProjects,
  onToDone,
  OPTIONS,
  overrideInOrder,
  overrideInOwnWordsLogged,
  retryOverride,
  stageApproved,
  toLateGate,
} from "../harness/late-gate-own-breaks.ts";
import { auditEvents, field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupLateGateProjects);

describe("a team's blocking check at the late Code Generation gate", () => {
  test("the refusal is the agent's step: a print that ends the turn, never an engine error a hook relays", () => {
    const r = toLateGate();
    expect(r.step).not.toBeNull();
    expect(r.step!.kind).toBe("print");
    expect(r.step!.ends_turn).toBe(true);
    expect(String(r.step!.message)).toContain("Fix findings,Override blocking sensors");
    // No relay line: the PostToolUse hook relays only an engine error.
    const relay = r.host.hook("rebuild-stage-graph", {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "bun .claude/tools/aidlc.ts engine orchestrate next" },
      tool_response: { stdout: `${JSON.stringify(r.step)}\n`, stderr: "" },
    });
    expect(relay.stdout).not.toContain("The workflow stopped with this error");
    // The gate stayed shut: nothing approved it after the refusal.
    expect(stageApproved(r.proj)).toBe(false);
    // The person is there: the turn ends at the question.
    expect(r.host.stop().blocked).toBe(false);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the refusal's ERROR_LOGGED row is the gate's own state command's, and nothing is approved over it", () => {
    const r = toLateGate();
    const row = auditEvents(r.proj).findLast((event) => event.event === "ERROR_LOGGED");
    expect(row && ["Tool", "Command"].map((name) => field(row.block, name)))
      .toEqual(["aidlc-state", "aidlc-state gate-start code-generation --project-dir <project-dir>"]);
    expect(row && field(row.block, "Error")).toMatch(/^Blocking gate sensor evaluation did not pass for "code-generation"/);
    expect(stageApproved(r.proj)).toBe(false);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("an Override in the person's own words counts when the agent records the question after their reply", () => {
    const r = toLateGate();
    const reply = overrideInOwnWordsLogged(r);
    expect(JSON.stringify(reply)).not.toMatch(BLOCKING);
    expect(onToDone(r)).toMatchObject({ kind: "done" });
    expect(stageApproved(r.proj)).toBe(true);
    expect(checkAsks(r)).toBe(1);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("once overridden, the gate is settled with it: the check is not asked again, nor the gate's approval", () => {
    const r = toLateGate();
    const reply = overrideInOrder(r);
    expect(reply.kind).toBe("print");
    expect(JSON.stringify(reply)).not.toMatch(BLOCKING);
    const asked = r.agent.asked.length;
    expect(onToDone(r)).toMatchObject({ kind: "done" });
    expect(stageApproved(r.proj)).toBe(true);
    expect(checkAsks(r)).toBe(1);
    expect(r.agent.asked.slice(asked).filter((a) => a.stage === "code-generation")).toEqual([]);
    // The stage's own approval carries the Override, by the engine, once.
    const opened = auditEvents(r.proj).filter((row) =>
      row.event === "STAGE_AWAITING_APPROVAL" && field(row.block, "Stage") === "code-generation");
    expect(opened.map((row) => field(row.block, "Blocking Sensor Override"))).toEqual(["true"]);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("the agent re-recording the check's question after the person's Override does not spend it", () => {
    const r = toLateGate();
    r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    r.agent.askPerson("blocking check", "code-generation", "A check failed on core's code summary. What next?",
      OPTIONS, "Override blocking sensors");
    r.agent.must("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
    r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    const reply = retryOverride(r);
    expect(JSON.stringify(reply)).not.toMatch(BLOCKING);
    expect(onToDone(r)).toMatchObject({ kind: "done" });
    expect(checkAsks(r)).toBe(1);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("under Continue automatically the turn ends at the check's question, with no carrying-on line", () => {
    const r = toLateGate({ autonomy: true });
    expect(r.step?.kind).toBe("print");
    expect(r.step?.ends_turn).toBe(true);
    const blocks = [0, 1, 2].map(() => r.host.stop()).filter((verdict) => verdict.blocked);
    expect(blocks).toEqual([]);
    // An Override still needs the person to leave Continue automatically first.
    r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    r.agent.askPerson("blocking check", "code-generation", "A check failed on core's code summary. What next?",
      OPTIONS, "Override blocking sensors");
    r.agent.must("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
    const reply = retryOverride(r);
    expect(reply.kind).toBe("print");
    expect(String(reply.message)).toContain("set-autonomy --mode gated");
    expect(stageApproved(r.proj)).toBe(false);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("an Override no reply of the person's stands behind does not count", () => {
    // No reply since the refusal: the agent cannot record an Override on its own (the logger's own
    // check), and the retry is refused as the agent's step, never an engine error.
    const alone = toLateGate();
    alone.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    const logged = alone.host.engine("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
    expect(logged.status).not.toBe(0);
    const refused = retryOverride(alone);
    expect(refused.kind).toBe("print");
    expect(refused.ends_turn).toBe(true);
    expect(String(refused.message)).toContain("Refusing blocking sensor override");
    expect(stageApproved(alone.proj)).toBe(false);

    // The person's reply answered another question the agent asked after the refusal.
    const other = toLateGate();
    other.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Which file should I look at first?",
      "--options", "core,extra");
    other.person.say("core");
    other.agent.must("log", "answer", "--stage", "code-generation", "--details", "core");
    other.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    other.host.engine("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
    const refusedToo = retryOverride(other);
    expect(String(refusedToo.message)).toContain("Refusing blocking sensor override");
    expect(stageApproved(other.proj)).toBe(false);
  }, SCOPE_RUN_TIMEOUT_MS);
});
