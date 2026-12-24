// covers: subcommand:aidlc-utility:scope-change, subcommand:aidlc-orchestrate:report, audit:SCOPE_CHANGED, audit:CEREMONY_SET
//
// A scope change part way through Construction keeps the Unit work already
// done, with no model (tests/harness/scope-change-run.ts). Classic, Units
// alpha and beta built one at a time: alpha is approved at its checkpoint and
// beta's NFR Design question is open when the person types a new scope. The
// change goes through and the run carries on to done: bugfix drops Functional
// Design and the NFR stages: they are settled as skipped for the Units that
// already did them (their files stay), and beta goes on to Code Generation.
// Alpha's checkpoint approval stands: the new plan's steps never ask about
// alpha again. The change to mvp is
// t-scope-run-moves-keeps-unit-work-to-mvp.

import { afterAll, describe, expect, test } from "bun:test";
import { switchAndFinish } from "../harness/scope-change-run.ts";
import { cleanupScopeProjects, field, SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupScopeProjects);

describe("a scope change in Construction keeps the Unit work already done", () => {
  test("classic to bugfix with beta in progress: the dropped stages are skipped, beta's code is built, done", () => {
    const { said, rows, worked, printed } = switchAndFinish("bugfix", []);
    expect(said).toContain("Switched to bugfix");
    expect(said).toContain("The beta Unit's NFR Design work is no longer part of the plan.");
    expect(rows.filter((e) => e.event === "STAGE_SKIPPED").map((e) => field(e.block, "Stage"))).toContain("functional-design");
    expect(worked.filter((d) => d.stage === "code-generation").map((d) => d.unit)).toEqual(["beta"]);
    // Said once, with the step the agent speaks from next (every engine call goes through bash).
    const line = "Functional Design is not part of the bugfix plan; what the Units already did for it stays as it is.";
    expect(printed.filter((out) => out.includes(line))).toHaveLength(1);
  }, SCOPE_RUN_TIMEOUT_MS);
});
