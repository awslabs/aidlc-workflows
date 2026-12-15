// covers: function:blockingSensorPicks, function:hasBlockingSensorOverrideAuthorization, audit:SENSOR_FAILED
//
// A team's blocking check at the late Code Generation gate, after the person's
// pick (the steps are tests/harness/late-gate-own-breaks.ts): a Fix reopens only
// the Unit the check named, and under Guard Policy strict a file changed after
// the Override opened the gate is checked again as the agent's step, never an
// engine error.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BLOCKING,
  cleanupLateGateProjects,
  OK,
  onToDone,
  OPTIONS,
  overrideInOrder,
  toLateGate,
} from "../harness/late-gate-own-breaks.ts";
import { activeRecord, auditEvents, field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupLateGateProjects);

describe("a team's blocking check at the late Code Generation gate", () => {
  test("a Fix pick recorded after the person's reply reopens only the Unit the check named", () => {
    const r = toLateGate();
    const reviewsBefore = auditEvents(r.proj).filter((row) => row.event === "REVIEW_REQUESTED").length;
    r.person.say("fix it please");
    r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
      "--options", OPTIONS.join(","));
    r.agent.must("log", "answer", "--stage", "code-generation", "--details", "Fix findings");
    const summary = `${activeRecord(r.proj).dir.slice(r.proj.length + 1)}/construction/core/code-generation/code-summary.md`;
    r.host.write(summary, `${readFileSync(join(r.proj, summary), "utf-8")}\n${OK}\n`);
    expect(onToDone(r)).toMatchObject({ kind: "done" });
    const reviews = auditEvents(r.proj).filter((row) => row.event === "REVIEW_REQUESTED").slice(reviewsBefore)
      .map((row) => field(row.block, "Unit"));
    expect(reviews).toEqual(["core"]);
  }, SCOPE_RUN_TIMEOUT_MS);

  test("Guard Policy strict: a file changed after the Override opened the gate is checked again as the agent's step, never an error", () => {
    const r = toLateGate({ policy: "strict" });
    expect(JSON.stringify(overrideInOrder(r))).not.toMatch(BLOCKING);
    // The person changes core's summary at the open gate, still without the team's line.
    r.person.say("I added a note to core's summary myself");
    const summary = `${activeRecord(r.proj).dir.slice(r.proj.length + 1)}/construction/core/code-generation/code-summary.md`;
    r.host.write(summary, `${readFileSync(join(r.proj, summary), "utf-8")}\nA note from the person.\n`);
    const step = r.agent.next();
    expect(step.kind).not.toBe("error");
    if (BLOCKING.test(JSON.stringify(step))) expect(step.ends_turn).toBe(true);
  }, SCOPE_RUN_TIMEOUT_MS);
});
