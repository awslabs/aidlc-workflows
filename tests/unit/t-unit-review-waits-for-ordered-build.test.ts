// covers: subcommand:aidlc-log:review, function:approvedUnitBuildHasNotStarted
//
// A Unit's review waits where the record shows a build that was ordered and has
// not started: a change or a redo of the Unit, a plan that changed since its
// code was built, a Unit that was never built. The other side, a built Unit that
// is only looked at again, is t-unit-looked-at-again. A review the person asked
// for in the message that sent the Unit back does not wait, once the agent names
// that message: the refusal says which ones it can name.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cleanupTestProject, resetAidlcEnv, seedBoltDag } from "../harness/fixtures.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  projects, removeStaged, stagedCopy, checkpoint, REVIEWER, CG, UNIT, fixture, tool, says, next, writePlan, approvePlan, build, reviewReady, redo,
  reopenFromStage, builtAndVerified, SHIPPED, lookedAtAgain, checkpointApproved, planApprovedAgain,
  reviewWaits, lookAfterTheContractMoved, reviewedAndApprovedAsItIs,
} from "../harness/unit-reopen.ts";

// The stage's checks run once before its review or gate; the fixture's documents
// are not written for them and they are not the subject here, so they stay off.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});
afterAll(removeStaged);

const ASKED = "Request changes: add a null check to alpha. Before you build it, have the reviewer look at the new plan";

// A chat taken up with a first line, then the Unit sent back at its own question
// in one message that asks for the review too. The plan check as most scopes
// ship it asks nothing about the changed plan.
const sentBackInOneMessage = (): string => stagedCopy("sent back in one message", () => {
  const p = fixture(true, CG, SHIPPED);
  seedBoltDag(p, [UNIT]);
  builtAndVerified(p);
  says(p, "/aidlc carry on");
  // Records keep whole seconds, and the refusal names the newest message first: the two come in two of them.
  Bun.sleepSync(1100);
  expect(checkpoint(p, "ask").status).toBe(0);
  says(p, ASKED);
  const rejected = checkpoint(p, "reject", ["--user-input", "Request Changes", "--reason", "Add a null check to alpha."]);
  expect(rejected.status, rejected.out).toBe(0);
  // Records keep whole seconds: what follows comes in a later one than the send-back.
  Bun.sleepSync(1100);
  expect(next(p).plan_approval?.status).toBe("revise");
  writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
  expect(next(p).plan_approval?.status).toBe("approved");
  return p;
});
const personAsked = (p: string, ...more: string[]) =>
  tool(p, "log", ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", "1", "--person-asked", ...more]);
const messages = (p: string) => readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN")
  .map((row) => readMessage(p, auditBlockField(row.block, "Message Id") as string)!);

describe("a Unit's review waits for the build that was ordered", () => {
  test("sent back at its own question in one message that asks for the review too: the refusal names what they sent since the last review, and either is taken", () => {
    const p = sentBackInOneMessage();
    reviewWaits(p);
    const [first, both] = messages(p).slice(-2);
    const refused = personAsked(p);
    expect(refused.status, refused.out).not.toBe(0);
    expect((JSON.parse(refused.out) as { error: string }).error).toStartWith(
      `If their message ${both.id} (sent ${both.at}) or ${first.id} (sent ${first.at}) asked for it, run the same command ` +
        `with --message <id>. Otherwise: Start the approved build for Unit "${UNIT}" before requesting its review. `,
    );
    for (const { id } of [both, first]) {
      const copy = sentBackInOneMessage();
      const recorded = personAsked(copy, "--message", id);
      expect(recorded.status, recorded.out).toBe(0);
      const row = readAuditShardEvents(copy).filter((entry) => entry.event === "REVIEW_REQUESTED").at(-1)?.block ?? "";
      expect(auditBlockField(row, "Message Id")).toBe(id);
    }
  });

  test("the shipped Guard Policy, once built on a plan that changed with no new question, then reopened and its plan changed: the review waits", () => {
    const p = fixture(true, CG, SHIPPED);
    seedBoltDag(p, [UNIT]);
    writePlan(p);
    approvePlan(p);
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
    expect(next(p).plan_approval?.status).toBe("approved");
    build(p, { ticked: true });
    reviewReady(p, 1);
    checkpointApproved(p);
    Bun.sleepSync(1100);
    says(p, "go back to code generation for alpha, I want it to log each call too");
    expect(reopenFromStage(p)).toBeNull();
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n- [ ] Step 3: log each call\n");
    planApprovedAgain(p);
    reviewWaits(p);
    build(p);
    reviewReady(p, 1);
  });

  test("a Unit added after the stage was reopened: its review waits for its first build", () => {
    const { p, before } = lookedAtAgain("on", "the stage");
    seedBoltDag(p, [UNIT, "beta"]);
    planApprovedAgain(p);
    reviewedAndApprovedAsItIs(p, before);
    expect(next(p)).toMatchObject({ stage: CG, unit: "beta" });
    writePlan(p, "", "beta");
    planApprovedAgain(p);
    reviewWaits(p, "beta");
  });

  test("a first build after a jump forward to Code Generation: the review waits for it", () => {
    const p = fixture(true, "functional-design");
    const jumped = tool(p, "jump", ["execute", "--target", CG, "--direction", "forward", "--scope", "classic"]);
    expect(jumped.status, jumped.out).toBe(0);
    expect(readAuditShardEvents(p).some((row) => row.event === "STAGE_JUMPED")).toBe(true);
    writePlan(p);
    planApprovedAgain(p);
    reviewWaits(p);
  });

  test("reopened and its plan changed: the review waits for the build of the change", () => {
    const { p } = lookedAtAgain("on", "the Unit");
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
    planApprovedAgain(p);
    reviewWaits(p);
    build(p);
    reviewReady(p, 1);
  });

  test("a change asked for with the reopen of the Unit: the review waits for its build", () => {
    const p = fixture(true);
    builtAndVerified(p);
    says(p, "Request changes: add a null check to alpha");
    // As in lookedAtAgain: the reopen comes in a later second than the message.
    Bun.sleepSync(1100);
    const reopened = tool(p, "jump", ["reopen", "--target", CG, "--stages", CG, "--units", UNIT, "--scope", "classic", "--via", "change"]);
    expect(reopened.status, reopened.out).toBe(0);
    expect(next(p).plan_approval?.status).toBe("revise");
    writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
    planApprovedAgain(p);
    reviewWaits(p);
    build(p);
    reviewReady(p, 1);
  });

  test("a Redo of the Unit with its plan unchanged: the review waits for the new build", () => {
    const p = fixture(true);
    builtAndVerified(p);
    redo(p);
    planApprovedAgain(p);
    reviewWaits(p);
    build(p);
    reviewReady(p, 1);
  });

  for (const changed of ["a step", "the test instructions"] as const) {
    test(`a testing rule and ${changed} changed since the build: the review waits for the build of the change`, () => {
      const { p } = lookAfterTheContractMoved(SHIPPED, "a testing rule", changed);
      reviewWaits(p);
      build(p);
      reviewReady(p, 1);
    });
  }

  // The limit: the copy of the approved plan that tells the engine's block from the plan's words is not in the record.
  test("a testing rule changed since the build, on a machine without the approved plan's copy: the review still waits", () => {
    const { p } = lookAfterTheContractMoved(SHIPPED, "a testing rule", "nothing", false);
    reviewWaits(p);
  });
});
