// covers: hook:aidlc-plan-approval-guard, subcommand:aidlc-log:review
//
// The person sends built code back with a change and has the new plan reviewed
// before it is built. The reviewer runs the tests and prints their exit status
// (`node --test ...; echo "EXIT:$?"`). The plan-approval guard cannot read such
// a line whole, so it counts it as a change of the build and starts the build
// before it: the steps the plan kept ticked open under the review, strict then
// refuses the verdict because the plan changed (#4291), and every later step
// takes the build as begun. A reviewer that writes its review through the shell
// in such a line, or with a patch the line does not hold, does the same. While
// a review waits for its verdict, a shell line the guard cannot read that names
// no code is let through and recorded as before, and starts nothing. What says
// that it builds still starts the build then, and once the verdict is in such a
// line does too. With reviews switched off the one review there is, the one the
// person asks for, is held the same way. A line the guard reads whole that only
// reads starts nothing at either time, with AI-DLC's own status on it too.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { cleanupTestProject, resetAidlcEnv, seededStateFile } from "../harness/fixtures.ts";
import {
  answer, auditEvents, DEVELOPER, next, openCodeGenerationGate, reply, reviewText, runNamed, SESSION, SHAPES, stageDir, writePlan,
  type RunResult, type ToolCall,
} from "../harness/code-generation-states.ts";
import { auditBlockField } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks run once before its review or gate; the fixture's documents
// are not written for them and they are not the subject here, so they stay off.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();
const projects: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop());
});

type Policy = "strict" | "relaxed" | "off";
const REVIEWER = "aidlc-architecture-reviewer-agent";
const CHANGE = "Request changes: refuse an empty title";
const TESTS_AND_STATUS = `node --test test/slugify.test.js; echo "EXIT:$?"`;
const PATCH_FROM_FILE = "cat review.patch | apply_patch";
const claude = SHAPES.find((shape) => shape.name === "claude")!;

const plan = (proj: string): string => readFileSync(join(stageDir(proj), "code-generation-plan.md"), "utf-8");
const keepsItsTicks = (proj: string): boolean => plan(proj).includes("- [x] Step 1");

function engine(proj: string, args: string): RunResult {
  return runNamed(proj, `bun .claude/tools/aidlc.ts engine ${args}`);
}

const review = (proj: string, more = ""): RunResult =>
  engine(proj, `log review --stage code-generation --reviewer ${REVIEWER} --iteration 1${more}`);

// The code is built and sent back, and its plan says the change, the first
// step still ticked. The build of the change has not started.
function sentBack(policy: Policy): string {
  const proj = openCodeGenerationGate(policy);
  projects.push(proj);
  reply(proj, CHANGE);
  const rejected = engine(proj, "orchestrate report --stage code-generation --result rejected --user-input 'Request Changes' --reason 'refuse an empty title'");
  expect(rejected.status, `${rejected.stdout}${rejected.stderr}`).toBe(0);
  // Records keep whole seconds: what follows comes in a later one than the send-back.
  Bun.sleepSync(1100);
  expect(next(proj).plan_approval?.status).toBe("revise");
  writePlan(proj, "- [ ] Step 2: refuse an empty title\n");
  writeFileSync(join(stageDir(proj), "code-generation-plan.md"), plan(proj).replace("- [ ] Step 1", "- [x] Step 1"));
  if (policy === "strict") {
    expect(next(proj).ask_type).toBe("plan-approval");
    reply(proj, "approve");
    expect(answer(proj, "Approve Plan").status).toBe(0);
  }
  expect(next(proj).plan_approval?.status).toBe("approved");
  return proj;
}

// The review of the new plan is asked for; the file its reviewer writes, from the project's folder.
function reviewAsked(proj: string): string {
  const asked = review(proj);
  expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
  expect(keepsItsTicks(proj)).toBe(true);
  return (JSON.parse(asked.stdout) as { reviewFile: string }).reviewFile;
}

function verdictGiven(proj: string, reviewFile: string): void {
  const file = join(proj, reviewFile);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, reviewText(REVIEWER));
  const recorded = review(proj, " --verdict READY");
  expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
}

// The guard before a tool call, as the host asks it; it lets each of these through.
async function guardLetsThrough(proj: string, call: ToolCall): Promise<void> {
  expect(await claude.call(proj, SESSION, call)).toEqual({ code: 0, said: "" });
}

const linesLetThrough = (proj: string): (string | null)[] => auditEvents(proj)
  .filter((row) => row.event === "GUARD_STOOD_ASIDE" && auditBlockField(row.block, "Guard") === "plan-approval")
  .map((row) => auditBlockField(row.block, "Details"));

describe("the review of the new plan waits", () => {
  // What the reviewer runs, and what the guard's row keeps of it: the line, or the file the line names.
  const lines: [string, (reviewFile: string) => string, (reviewFile: string) => string][] = [
    ["prints the exit status of its test run", () => TESTS_AND_STATUS, () => TESTS_AND_STATUS],
    // An end word without quotes leaves the text to the shell, and a backtick in it runs a command.
    ["writes its review through the shell", (file) => `cat > ${file} <<EOF\n${reviewText(REVIEWER)}\nNot in \`src/slugify.ts\` yet.\nEOF`, (file) => file],
    // The line does not hold the patch, so what it writes cannot be read.
    ["writes its review with a patch from a file", () => PATCH_FROM_FILE, () => PATCH_FROM_FILE],
  ];
  for (const [does, line, kept] of lines) {
    for (const policy of ["relaxed", "off"] as const) {
      test(`Guard Policy ${policy}, its reviewer ${does}: that is recorded, the plan keeps its ticks and the verdict is taken`, async () => {
        const proj = sentBack(policy);
        const file = reviewAsked(proj);
        const before = plan(proj);
        await guardLetsThrough(proj, { tool: "Bash", command: line(file) });
        const rows = linesLetThrough(proj);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEndWith(kept(file));
        expect(plan(proj)).toBe(before);
        verdictGiven(proj, file);
      });
    }

    test(`Guard Policy strict, its reviewer ${does}: the verdict is taken, and the plan keeps its ticks`, async () => {
      const proj = sentBack("strict");
      const file = reviewAsked(proj);
      const before = plan(proj);
      await guardLetsThrough(proj, { tool: "Bash", command: line(file) });
      verdictGiven(proj, file);
      expect(plan(proj)).toBe(before);
    });
  }

  for (const policy of ["strict", "off"] as const) {
    test(`Guard Policy ${policy}, a line that only reads has AI-DLC's status on it: nothing is recorded or started, then or once the verdict is in`, async () => {
      const proj = sentBack(policy);
      const file = reviewAsked(proj);
      const before = plan(proj);
      const reads = "cat src/slugify.ts; node --version; aidlc engine status";
      await guardLetsThrough(proj, { tool: "Bash", command: reads });
      expect(linesLetThrough(proj)).toEqual([]);
      expect(plan(proj)).toBe(before);
      verdictGiven(proj, file);
      await guardLetsThrough(proj, { tool: "Bash", command: reads });
      expect(linesLetThrough(proj)).toEqual([]);
      expect(plan(proj)).toBe(before);
    });
  }
});

describe("reviews are switched off for the work", () => {
  // The switch of the person, as it stands in the state once the change is planned.
  function reviewsOff(policy: Policy): string {
    const proj = sentBack(policy);
    const state = readFileSync(seededStateFile(proj), "utf-8");
    writeFileSync(seededStateFile(proj), state.replace("- **Scope**: poc", "- **Scope**: poc\n- **Review Override**: none"));
    expect(readFileSync(seededStateFile(proj), "utf-8")).not.toBe(state);
    // The switch puts the step on record out of date; the agent asks for it again.
    expect(next(proj).plan_approval?.status).toBe("approved");
    expect(keepsItsTicks(proj)).toBe(true);
    return proj;
  }

  for (const policy of ["strict", "off"] as const) {
    test(`Guard Policy ${policy}: the review the person asks for keeps the plan's ticks, and its verdict is taken`, async () => {
      const proj = reviewsOff(policy);
      reply(proj, "Before you build it, have the reviewer look at the new plan");
      const message = auditBlockField(auditEvents(proj).findLast((row) => row.event === "HUMAN_TURN")!.block, "Message Id");
      const asked = review(proj, ` --person-asked --message ${message}`);
      expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
      const before = plan(proj);
      await guardLetsThrough(proj, { tool: "Bash", command: TESTS_AND_STATUS });
      verdictGiven(proj, (JSON.parse(asked.stdout) as { reviewFile: string }).reviewFile);
      expect(plan(proj)).toBe(before);
      expect(keepsItsTicks(proj)).toBe(true);
    });
  }

  test("Guard Policy strict: with no review asked for, a line the guard cannot read starts the build", async () => {
    const proj = reviewsOff("strict");
    await guardLetsThrough(proj, { tool: "Bash", command: TESTS_AND_STATUS });
    expect(keepsItsTicks(proj)).toBe(false);
  });
});

describe("what still starts the build", () => {
  const brief = (proj: string): string => {
    const written = runNamed(proj, "bun .claude/tools/aidlc-testing-posture.ts brief --stage-level");
    expect(written.status, `${written.stdout}${written.stderr}`).toBe(0);
    return written.stdout;
  };
  const acts: [string, (proj: string) => ToolCall][] = [
    ["the developer is sent", (proj) => ({ tool: "Task", agent: DEVELOPER, prompt: brief(proj) })],
    ["a file of the project is written", (proj) => ({ tool: "Write", path: join(proj, "src", "slugify.ts") })],
    ["a line the guard cannot read names a file of the project", () => ({ tool: "Bash", command: `${TESTS_AND_STATUS} > src/slugify.ts` })],
  ];
  for (const policy of ["strict", "off"] as const) {
    for (const [act, call] of acts) {
      test(`Guard Policy ${policy}: the review waits and ${act}`, async () => {
        const proj = sentBack(policy);
        reviewAsked(proj);
        await guardLetsThrough(proj, call(proj));
        expect(keepsItsTicks(proj)).toBe(false);
      });
    }

    test(`Guard Policy ${policy}: the review has its verdict and a line the guard cannot read is run`, async () => {
      const proj = sentBack(policy);
      verdictGiven(proj, reviewAsked(proj));
      expect(keepsItsTicks(proj)).toBe(true);
      await guardLetsThrough(proj, { tool: "Bash", command: TESTS_AND_STATUS });
      expect(keepsItsTicks(proj)).toBe(false);
    });
  }
});
