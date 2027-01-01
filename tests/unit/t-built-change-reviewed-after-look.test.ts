// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-log:review, function:unitReceiptOnlyStep, function:approvedUnitBuildHasNotStarted
//
// A built Unit is sent back and the person has its new plan reviewed before the
// change is built ("the look"). The request's row says so (Before Build), and
// once the build has started `next` names one review of the work as it is now,
// where something changed since the look and the attempt's one recovery is free.
// Every other road ends at the Unit's completion, as it did. Under relaxed and
// off, where the look is kept through the build; strict makes it stale
// (t-review-asked-before-its-build.test.ts). Each case runs what the engine
// names and what a person or an agent does between.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject, resetAidlcEnv } from "../harness/fixtures.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, removeStaged, CG, UNIT, REVIEWER, SESSION, SHIPPED, STRICT, RELAXED, tool, says, next, approves, build, reviewReady, stageDir,
  hooksStop, hookBefore, checkpoint, checkpointApproved, editState, planFile, sentBack, planReviewedFirst, personAsksForIt, inTheirChat,
  reviewAsked, verdictGiven, reviewed, changeBuilt, buildStarted, handsTheBuildOut, owesItsCompletion, requests, step,
  TESTS, TESTS_AND_STATUS,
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

const NEW_CHAT = "01995000-7a11-7000-8000-00000000b4ff";
const NAMED = `Unit "${UNIT}"'s last review was taken before its build started, so request one of the work as it is now: run \``;

function namesTheReview(p: string, iteration: number, args: string[] = []): void {
  const named = step(p, args);
  const { kind, message, unit_record_step, narration } = named;
  expect(kind, JSON.stringify({ kind, message, unit_record_step, narration })).toBe("print");
  expect(message).toStartWith(NAMED);
  expect(named.message).toContain(`review --stage ${CG} --reviewer ${REVIEWER} --unit ${UNIT} --iteration ${iteration} `);
}

const beforeBuild = (p: string): (string | null)[] => requests(p).map((row) => auditBlockField(row, "Before Build"));

// The commands a step names before its own `next`, run as printed, and nothing else.
function runsWhatItNames(p: string, named: string): void {
  const commands = [...named.matchAll(/`[^`]*?(?:aidlc-(\w+)\.ts|engine (\w+)) ([^`]+)`/g)]
    .map(([, source, native, args]) => [source ?? native, args] as const)
    .filter(([route]) => route !== "orchestrate");
  expect(commands.length, named).toBeGreaterThan(0);
  for (const [route, args] of commands) {
    const ran = tool(p, route, args.split(" "));
    expect(ran.status, ran.out).toBe(0);
  }
}

// The Unit owes its completion and nothing more; it is recorded, and its checkpoint is the next step.
function finishes(p: string): void {
  runsWhatItNames(p, owesItsCompletion(p));
  expect(step(p).construction_checkpoint).toMatchObject({ unit: UNIT, ready: true });
}

// A build that finds nothing to do: only its start, which clears the plan's ticks.
function buildDidNothing(p: string, ticks: "put back" | "left cleared"): void {
  const plan = readFileSync(planFile(p));
  buildStarted(p);
  if (ticks === "put back") writeFileSync(planFile(p), plan);
}

// Where the approval's own receipts are kept: on this machine, not in the record.
function receiptsGone(p: string): void {
  const kept = readdirSync(p, { recursive: true, encoding: "utf-8" })
    .filter((name) => /[\\/]plan-approval[\\/]receipt-[0-9a-f]+\.json$/.test(name));
  expect(kept.length).toBeGreaterThan(0);
  for (const name of kept) unlinkSync(join(p, name));
}

for (const [policy, label] of [[RELAXED, "relaxed"], [SHIPPED, "off, as shipped"]] as const) {
  describe(`Guard Policy ${label}: the new plan reviewed first, then its build`, () => {
    test("1. the review of the built Unit is named, taken once, and the Unit finishes on it", () => {
      const p = planReviewedFirst(policy);
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
      reviewed(p, 2);
      expect(beforeBuild(p)).toEqual([null, "true", null]);
      expect(auditBlockField(requests(p)[2], "Recovery")).toBe("stale-receipt");
      finishes(p);
      const verified = checkpoint(p, "verify");
      expect(verified.json?.change_notices, verified.out).toBeUndefined();
      const question = checkpoint(p, "ask");
      expect(question.status, question.out).toBe(0);
      expect(question.json?.check_offer).toBeUndefined();
      checkpointApproved(p);
    });

    for (const passes of [1, 2] as const) {
      test(`${passes === 1 ? "2" : "16"}. nothing changed after the look, ${passes} review pass${passes === 1 ? "" : "es"}: the completion, no review named`, () => {
        const p = planReviewedFirst(policy, { passes });
        handsTheBuildOut(step(p));
        buildDidNothing(p, "put back");
        finishes(p);
        expect(requests(p)).toHaveLength(2);
      });
    }

    test("3. the named review is asked for and waits: a new chat gets the step for a waiting review", () => {
      const p = planReviewedFirst(policy);
      changeBuilt(p);
      namesTheReview(p, 2);
      const file = reviewAsked(p, 2);
      says(p, "/aidlc --resume", NEW_CHAT);
      const waiting = step(p, ["--resume"]);
      expect(waiting.kind, JSON.stringify(waiting).slice(0, 800)).toBe("print");
      expect(waiting.message).not.toContain("taken before its build started");
      expect(waiting.message).toContain("--iteration 2 --verdict");
      verdictGiven(p, 2, file);
      finishes(p);
    });

    test("4. the look was asked again once before its verdict: told by its request", () => {
      const p = sentBack(policy);
      const asked = personAsksForIt(p);
      inTheirChat(() => reviewAsked(p, 1, asked));
      verdictGiven(p, 1, reviewAsked(p, 1, ["--retry-pending"]));
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
    });

    test("5. the look was replaced before the build, on their second word: the row in its place says it too", () => {
      const p = sentBack(policy);
      const asked = personAsksForIt(p);
      inTheirChat(() => reviewAsked(p, 1, asked));
      writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replace("add a null check to alpha", "add a null check to alpha, and say so"));
      const again = personAsksForIt(p, "I changed the plan, have it reviewed as it is now");
      const file = inTheirChat(() => reviewAsked(p, 1, again));
      expect(auditBlockField(requests(p).at(-1) ?? "", "Replaces Request Id")).not.toBeNull();
      verdictGiven(p, 1, file);
      expect(beforeBuild(p)).toEqual([null, "true", "true"]);
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
    });

    test("6. the look got no verdict and the review of the built Unit took its place: no other is named", () => {
      const p = sentBack(policy);
      const asked = personAsksForIt(p);
      inTheirChat(() => reviewAsked(p, 1, asked));
      changeBuilt(p);
      expect(JSON.stringify(step(p))).not.toContain("taken before its build started");
      reviewed(p, 1);
      expect(beforeBuild(p).at(-1)).toBeNull();
      finishes(p);
    });

    test("7. the build stopped half way: the work is reviewed as it is, also in a new chat", () => {
      const p = planReviewedFirst(policy);
      handsTheBuildOut(step(p));
      buildStarted(p);
      writeFileSync(join(p, "src", `${UNIT}.ts`), `export const ${UNIT} = 2; // no null check yet\n`);
      namesTheReview(p, 2);
      says(p, "/aidlc --resume", NEW_CHAT);
      namesTheReview(p, 2, ["--resume"]);
      reviewed(p, 2, [], "NOT-READY");
      finishes(p);
    });

    test("8. the review of the built Unit says NOT-READY: it is final, no second one is named", () => {
      const p = planReviewedFirst(policy);
      changeBuilt(p);
      namesTheReview(p, 2);
      reviewed(p, 2, [], "NOT-READY");
      finishes(p);
      expect(requests(p)).toHaveLength(3);
    });

    test("9. two looks before the build: the built Unit is reviewed after the second", () => {
      const p = planReviewedFirst(policy);
      const again = personAsksForIt(p, "have the reviewer look at it once more");
      inTheirChat(() => reviewed(p, 2, again));
      expect(beforeBuild(p)).toEqual([null, "true", "true"]);
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 3);
    });

    test("10. the look taken while another step is on record, by the agent itself: the row says it, and the built Unit is reviewed", () => {
      const p = sentBack(policy);
      // A setting changed since the last `next`: the step on record is not this state's, and the wait for the build stands aside.
      editState(p, "- **Depth**: Standard", "- **Depth**: Comprehensive");
      reviewed(p, 1);
      const look = requests(p).at(-1) ?? "";
      expect(auditBlockField(look, "Person Asked")).toBeNull();
      expect(auditBlockField(look, "Before Build")).toBe("true");
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
    });

    test("10. the look asked as the first words of a new chat: the built Unit is reviewed", () => {
      const p = sentBack(policy);
      const asked = personAsksForIt(p, undefined, NEW_CHAT);
      inTheirChat(() => reviewed(p, 1, asked), NEW_CHAT);
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
    });

    test("11. a first try at the wrong pass does not close the way for the right one", () => {
      const p = planReviewedFirst(policy);
      changeBuilt(p);
      namesTheReview(p, 2);
      const wrong = tool(p, "log", ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", "3"]);
      expect(wrong.status, wrong.out).not.toBe(0);
      expect(wrong.out).toContain("Retry with --iteration 2");
      namesTheReview(p, 2);
      reviewed(p, 2);
      finishes(p);
    });

    test("12. the code changed after the Unit's last review, before it was sent back", () => {
      const p = planReviewedFirst(policy, { fixedBefore: true });
      changeBuilt(p);
      namesTheReview(p, 2);
    });

    test("12. the build adds a file to the Unit's list", () => {
      const p = planReviewedFirst(policy);
      changeBuilt(p);
      writeFileSync(join(p, "src", "guard.ts"), "export const guard = (value: unknown) => value !== null;\n");
      writeFileSync(join(stageDir(p), "source-manifest.json"), JSON.stringify({
        stage: CG, unit: UNIT, version: 1, writes: [{ path: `src/${UNIT}.ts` }, { path: "src/guard.ts" }],
      }));
      namesTheReview(p, 2);
      reviewed(p, 2);
      finishes(p);
    });

    test("13. the one recovery already spent in the attempt: the completion", () => {
      const p = sentBack(policy);
      changeBuilt(p);
      // The review of the change they sent it back for is the attempt's one recovery.
      reviewReady(p, 1);
      expect(auditBlockField(requests(p).at(-1) ?? "", "Recovery")).toBe("stale-receipt");
      // They change the plan again and approve it anew, with no send-back between.
      says(p, "I want to change the plan, show it to me again");
      const review = tool(p, "log", ["answer", "--stage", CG, "--checkpoint", "plan-approval", "--details", "Review the plan"]);
      expect(review.status, review.out).toBe(0);
      writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replace("- [x] Step 2", "- [ ] Step 3: name the null check\n- [x] Step 2"));
      expect(next(p).ask_type).toBe("plan-approval");
      approves(p);
      expect(next(p).plan_approval).toEqual({ status: "approved" });
      const asked = personAsksForIt(p);
      inTheirChat(() => reviewed(p, 2, asked));
      expect(beforeBuild(p)).toEqual([null, null, "true"]);
      handsTheBuildOut(step(p));
      changeBuilt(p);
      finishes(p);
    });

    test("14. two review passes: the review of the built Unit is named once", () => {
      const p = planReviewedFirst(policy, { passes: 2 });
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 2);
      reviewed(p, 2);
      finishes(p);
    });

    test("15. the hooks stopped after the look: the completion as before, never the build again and again", () => {
      const p = planReviewedFirst(policy);
      hooksStop(p, 10);
      next(p);
      writeFileSync(join(p, "src", `${UNIT}.ts`), `export const ${UNIT} = 2;\n`);
      writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replaceAll("- [ ] Step", "- [x] Step"));
      owesItsCompletion(p);
      owesItsCompletion(p);
    });

    test("17. the build done and its steps left unticked: its review, no second build", () => {
      const p = planReviewedFirst(policy);
      handsTheBuildOut(step(p));
      writeFileSync(join(p, "src", `${UNIT}.ts`), `export const ${UNIT} = 2;\n`);
      build(p, { finished: false });
      expect(readFileSync(planFile(p), "utf-8")).toContain("- [ ] Step 1");
      namesTheReview(p, 2);
      reviewed(p, 2);
      finishes(p);
    });

    test("18. reviews switched off between the look and the end of the build: none is named", () => {
      const p = planReviewedFirst(policy);
      changeBuilt(p);
      editState(p, "## Runtime State\n", "## Runtime State\n- **Review Override**: none\n");
      // With reviews off a reopened Unit's step comes back to have its files checked, as for any build.
      const { kind, narration, message, unit_record_step } = step(p);
      expect({ kind, message, unit_record_step }).toEqual({ kind: "run-stage", message: undefined, unit_record_step: undefined });
      expect(narration).toBe(`Picking up ${UNIT}'s code: all 2 steps are done, checking their files.`);
      for (const action of ["start", "complete"]) {
        const recorded = tool(p, "state", ["unit", action, "--stage", CG, "--unit", UNIT]);
        expect(recorded.status, recorded.out).toBe(0);
      }
      expect(step(p).construction_checkpoint).toMatchObject({ unit: UNIT, ready: true });
      expect(requests(p)).toHaveLength(2);
    });

    test("19. a second look the agent took while the wait stood aside keeps the recovery free for the build's review", () => {
      const p = planReviewedFirst(policy);
      writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replace("add a null check to alpha", "add a null check to alpha, and say so"));
      editState(p, "- **Depth**: Standard", "- **Depth**: Comprehensive");
      reviewed(p, 2);
      const look = requests(p).at(-1) ?? "";
      expect(auditBlockField(look, "Before Build")).toBe("true");
      expect(auditBlockField(look, "Recovery")).toBeNull();
      handsTheBuildOut(step(p));
      changeBuilt(p);
      namesTheReview(p, 3);
      reviewed(p, 3);
      finishes(p);
    });

    test("20. sent back with nothing to build, the build's start undone: the completion", () => {
      const p = planReviewedFirst(policy, { nothingToBuild: true });
      handsTheBuildOut(step(p));
      buildDidNothing(p, "put back");
      finishes(p);
    });

    test("20. sent back with nothing to build, its ticks left cleared: one review of the work as it is, then the completion", () => {
      const p = planReviewedFirst(policy, { nothingToBuild: true });
      handsTheBuildOut(step(p));
      buildDidNothing(p, "left cleared");
      namesTheReview(p, 2);
      reviewed(p, 2);
      finishes(p);
    });

    // The last two are lines the hook reads whole. The middle one differs from the first by its dollar sign alone.
    for (const [line, how, unread] of [
      [TESTS_AND_STATUS, "and prints their exit status", true],
      [TESTS_AND_STATUS.replace("$", ""), "and prints fixed words", false],
      [TESTS, "and nothing more", false],
    ] as const) {
      test(`22. the reviewer runs the tests before the build ${how}: the build is still handed out, and what it built is reviewed`, () => {
        const p = sentBack(policy);
        const asked = personAsksForIt(p);
        const file = inTheirChat(() => reviewAsked(p, 1, asked));
        const plan = readFileSync(planFile(p), "utf-8");
        hookBefore(p, line);
        // Let through and recorded, as any such line under a lowered fence.
        const aside = readAuditShardEvents(p).filter((row) => row.event === "GUARD_STOOD_ASIDE").map((row) => auditBlockField(row.block, "Details"));
        expect(aside).toEqual(unread ? [line] : []);
        verdictGiven(p, 1, file);
        expect(beforeBuild(p)).toEqual([null, "true"]);
        handsTheBuildOut(step(p));
        expect(readFileSync(planFile(p), "utf-8")).toBe(plan);
        changeBuilt(p);
        namesTheReview(p, 2);
        reviewed(p, 2);
        expect(beforeBuild(p)).toEqual([null, "true", null]);
        finishes(p);
      });
    }

    test("21. the look on a machine without the approval's receipt: its row says nothing of the build", () => {
      const p = sentBack(policy);
      receiptsGone(p);
      const asked = personAsksForIt(p);
      inTheirChat(() => reviewed(p, 1, asked));
      expect(beforeBuild(p)).toEqual([null, null]);
    });
  });
}

// The approval on record stands in for a receipt this machine does not hold, and never shows a start.
test("21. strict, the plan approved anew and the receipt on another machine: the look's row says nothing of the build", () => {
  const p = sentBack(STRICT);
  receiptsGone(p);
  const asked = personAsksForIt(p);
  inTheirChat(() => reviewed(p, 1, asked), SESSION);
  expect(beforeBuild(p)).toEqual([null, null]);
});
