// covers: subcommand:aidlc-log:review, function:approvedPlanChangeReviewLine, function:approvedPlanChangeText,
// function:reviewRequestNote
//
// A Code Generation plan the person approved, changed after that approval and
// built without asking them again (the plan re-approval check stands aside, as
// under Guard Policy relaxed or off), is reviewed with that fact in the
// reviewer's brief. Without it, a reviewer handed the plan-approval record,
// which shows the plan as approved, beside a plan that says more, asked the
// person for a re-approval their setting does not ask for. These cases drive
// the real `next`, human-turn hook, plan-approval guard, `testing-posture
// brief` and `log review` over one Code Generation target and check:
//
//   - every review request's `agent_note` first carries the line for the
//     reviewer's brief that names its review file and says its folder already
//     exists, and the folder is there;
//   - relaxed and off, one Unit or stage level: the review request's
//     `agent_note` carries one more line for the reviewer's brief, naming what
//     changed in the change line's own words, that the person was not asked
//     again, and that the earlier approval stays the record, with the record
//     file named only while it is still that approval's;
//   - the line follows the plan re-approval check's own decision, not the
//     policy word: strict with the check switched off carries it, off with the
//     check switched back on carries none;
//   - strict after the person approved the changed plan, and any review with
//     no change since the approval, carry the folder line and nothing more,
//     byte for byte (pinned as literals, never through the function under
//     change), with the same JSON keys;
//   - beside another open work's line, both lines are carried.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  runOrchestrateNext,
  seedBoltDag,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  codeGenerationRecordDir,
  renderTestingContract,
  resolveTestingPosture,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { hooksHealthDir, hooksNeverRanHere } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { reviewRequestNote } from "../../dist/claude/.claude/tools/aidlc-directive.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const POSTURE = join(AIDLC_SRC, "tools", "aidlc-testing-posture.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const GUARD = join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const SESSION = "01995000-7a11-7000-8000-00000000c1df";
const UNIT = "unit-2";
const REVIEWER = "aidlc-architecture-reviewer-agent";
const STEPS = [
  "Step 1: add the cart model in `src/cart.ts`",
  "Step 2: add the totals in `src/totals.ts`",
  "Step 3: add the checkout in `src/checkout.ts`",
  "Step 4: Update the brief doc comment",
];
const INSTRUCTIONS = "# Unit Test Instructions\n\nRun `bun test src/cart.test.ts`.\n";
// The review request's JSON keys for a first request with only the folder
// line to carry: nothing new is handed over beside the note.
const MAIN_KEYS = ["agent_note", "emitted", "recordVerdict", "requestId", "reviewFile", "reviewed_at", "stage"];

interface Request {
  agent_note: string;
  reviewFile: string;
  recordVerdict: string;
  keys: string[];
}

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

function project(policy: "strict" | "relaxed" | "off", unit: string | null = UNIT, extraState = ""): string {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  writeFileSync(seededStateFile(proj), `# AI-DLC State Tracking

## Project Information
- **Project**: an approved plan that changes before its review
- **Project Type**: Greenfield
- **Scope**: ${unit === null ? "poc" : "feature"}
- **State Version**: 8
- **Skeleton Stance**: off
- **Guard Policy**: ${policy} (set by you)${unit === null ? "\n- **Plan Approval**: on (set by you)" : ""}${extraState}

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Minimal

## Stage Progress

### CONSTRUCTION PHASE
- [x] functional-design \u2014 EXECUTE
- [x] nfr-requirements \u2014 EXECUTE
- [x] nfr-design \u2014 EXECUTE
- [x] infrastructure-design \u2014 EXECUTE
- [-] code-generation \u2014 EXECUTE
- [ ] build-and-test \u2014 EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
- **Status**: Running
`, "utf-8");
  if (unit !== null) seedBoltDag(proj, [unit]);
  mkdirSync(join(proj, "src"), { recursive: true });
  writeFileSync(join(proj, "src", "base.ts"), "export const base = true;\n", "utf-8");
  return proj;
}

const recordDir = (proj: string, unit: string | null = UNIT) => codeGenerationRecordDir(proj, unit);
const planPath = (proj: string, unit: string | null = UNIT) => join(recordDir(proj, unit), "code-generation-plan.md");
const instructionsPath = (proj: string, unit: string | null = UNIT) =>
  join(recordDir(proj, unit), "unit-test-instructions.md");
const questionsPath = (proj: string, unit: string | null = UNIT) =>
  join(recordDir(proj, unit), "code-generation-questions.md");
const targetArgs = (unit: string | null): string[] => unit === null ? ["--stage-level"] : ["--unit", unit];

function planText(proj: string, steps: string[] = STEPS, ticked = false): string {
  return "# Code Generation Plan\n\n## Summary\n\n- Builds: a cart\n- Touches: src/\n- Tests: 3 unit tests\n\n" +
    `## Steps\n\n${steps.map((step) => `- [${ticked ? "x" : " "}] ${step}`).join("\n")}\n\n` +
    renderTestingContract(resolveTestingPosture(proj));
}

function env(proj: string): NodeJS.ProcessEnv {
  return { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" };
}

function next(proj: string): { ask_type?: string; plan_approval?: { status?: string } } {
  const result = runOrchestrateNext(ORCHESTRATE, proj, [], { env: env(proj) });
  expect(result.status, result.out).toBe(0);
  expect(result.directive, result.out).not.toBeNull();
  return result.directive as { ask_type?: string; plan_approval?: { status?: string } };
}

function run(proj: string, args: string[], input?: string): ReturnType<typeof spawnSync> {
  return spawnSync(BUN, args, {
    cwd: proj,
    env: env(proj),
    encoding: "utf-8",
    ...(input !== undefined ? { input } : {}),
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
}

function say(proj: string, prompt: string): void {
  const turn = run(proj, [DISPATCHER, "engine", "hook", "record-human-turn"],
    JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }));
  expect(turn.status, String(turn.stderr)).toBe(0);
}

/** The plan question is asked; the person approves in their own words and the agent records it. */
function approve(proj: string): void {
  expect(next(proj).ask_type).toBe("plan-approval");
  say(proj, "approve");
  const recorded = run(proj, [
    LOG, "answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan",
    "--project-dir", proj,
  ]);
  expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
}

function approvedPlan(proj: string, unit: string | null = UNIT): void {
  mkdirSync(recordDir(proj, unit), { recursive: true });
  writeFileSync(planPath(proj, unit), planText(proj), "utf-8");
  writeFileSync(instructionsPath(proj, unit), INSTRUCTIONS, "utf-8");
  approve(proj);
  expect(next(proj).plan_approval?.status).toBe("approved");
}

/** The person asks for more mid-build; the agent adds it to the plan and the test instructions. */
function addToPlan(proj: string, unit: string | null = UNIT): void {
  writeFileSync(planPath(proj, unit), planText(proj, [
    ...STEPS.slice(0, 3),
    "Step 4: Welcome each subscriber only once",
    "Step 5: Update the brief doc comment",
  ]), "utf-8");
  writeFileSync(instructionsPath(proj, unit), `${INSTRUCTIONS}\nAlso run \`bun test src/welcome.test.ts\`.\n`, "utf-8");
}

/** The worker brief at dispatch, which starts the build; then the code and the Step 5 files. */
function build(proj: string, unit: string | null = UNIT): void {
  const brief = run(proj, [POSTURE, "brief", ...targetArgs(unit), "--project-dir", proj]);
  expect(brief.status, String(brief.stderr)).toBe(0);
  const dispatch = run(proj, [GUARD], JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: SESSION,
    cwd: proj,
    tool_name: "Task",
    tool_input: { subagent_type: "aidlc-developer-agent", prompt: String(brief.stdout) },
  }));
  expect(dispatch.status, String(dispatch.stderr)).toBe(0);
  writeBuildArtifacts(proj, unit);
}

function writeBuildArtifacts(proj: string, unit: string | null = UNIT): void {
  writeFileSync(join(proj, "src", "cart.ts"), "export const cart = [];\n", "utf-8");
  const dir = recordDir(proj, unit);
  writeFileSync(join(dir, "code-summary.md"), "# Code Summary\n\n- `src/cart.ts`: the cart.\n", "utf-8");
  writeFileSync(join(dir, "traceability.json"), "{}\n", "utf-8");
  if (unit !== null) {
    writeFileSync(join(dir, "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit, version: 1, writes: [{ path: "src/cart.ts" }],
    }, null, 2)}\n`, "utf-8");
  }
}

// The stage's checks run first and name what they found in the fixture's
// bare traceability file; the request run again after them is recorded.
function requestReview(proj: string, unit: string | null = UNIT): Request {
  const args = [
    LOG, "review", "--stage", "code-generation", "--reviewer", REVIEWER, "--iteration", "1",
    ...(unit === null ? [] : ["--unit", unit]), "--project-dir", proj,
  ];
  let result = run(proj, args);
  if (String(result.stdout).includes('"kind":"print"')) result = run(proj, args);
  const out = `${result.stdout}${result.stderr}`;
  expect(result.status, out).toBe(0);
  const line = String(result.stdout).split("\n").find((row) => row.includes('"emitted":"REVIEW_REQUESTED"'));
  expect(line, out).toBeDefined();
  const json = JSON.parse(line as string) as Record<string, unknown>;
  return {
    agent_note: String(json.agent_note),
    reviewFile: String(json.reviewFile),
    recordVerdict: String(json.recordVerdict),
    keys: Object.keys(json).sort(),
  };
}

// The dispatch sentence every review request's note opens with, word for word.
const dispatchNote = (request: Request): string =>
  `Dispatch ${REVIEWER} as a subagent and have it write ${request.reviewFile}: that file is the reviewer's, so never ` +
  `write it yourself and never stand in for it. When its verdict is back, record it with \`${request.recordVerdict}\`.`;

// The line every review request has the brief carry first, word for word.
const folderLine = (request: Request): string =>
  `Your review file is ${request.reviewFile} (its folder already exists).`;

// The note of a review request whose brief carries the folder line and nothing more.
const folderNote = (request: Request): string =>
  `${dispatchNote(request)} Its brief carries this line word for word: ${folderLine(request)}`;

const changeLine = (proj: string, unit: string | null = UNIT, record = true): string =>
  "The person approved this code plan, and what they approved changed after that: step 4 now says " +
  "\"Step 4: Welcome each subscriber only once\" instead of \"Step 4: Update the brief doc comment\", and 1 more " +
  "step changed, and the test instructions changed too. The plan re-approval check is off for this piece of work, " +
  "so they were not asked again, and their earlier approval stays the record" +
  (record ? `: \`${relative(proj, questionsPath(proj, unit)).split("\\").join("/")}\` is the record of that ` +
    "approval, with the summary of the plan as they approved it." : ".");

describe("the review of an approved plan that changed and built without asking again", () => {
  for (const policy of ["off", "relaxed"] as const) {
    test(`${policy}, one Unit: the reviewer's brief carries what changed and that the approval stays the record`, () => {
      const proj = project(policy);
      approvedPlan(proj);
      addToPlan(proj);
      build(proj);
      const request = requestReview(proj);
      expect(request.agent_note).toBe(
        `${dispatchNote(request)} Its brief carries these lines word for word: ${folderLine(request)} ${changeLine(proj)}`,
      );
      expect(request.keys).toEqual(MAIN_KEYS);
    });
  }

  test("off, stage level (no Units): the same line, naming the stage's own record", () => {
    const proj = project("off", null);
    approvedPlan(proj, null);
    addToPlan(proj, null);
    build(proj, null);
    const request = requestReview(proj, null);
    expect(request.agent_note).toBe(
      `${dispatchNote(request)} Its brief carries these lines word for word: ${folderLine(request)} ${changeLine(proj, null)}`,
    );
  });

  test("off, the record file no longer that approval's: the line names no record file", () => {
    const proj = project("off");
    approvedPlan(proj);
    addToPlan(proj);
    build(proj);
    writeFileSync(questionsPath(proj), `${readFileSync(questionsPath(proj), "utf-8")}\nA note added later.\n`, "utf-8");
    const request = requestReview(proj);
    expect(request.agent_note).toBe(
      `${dispatchNote(request)} Its brief carries these lines word for word: ${folderLine(request)} ${changeLine(proj, UNIT, false)}`,
    );
  });

  test("strict with the plan re-approval check switched off for this work: the engine did not ask, so the line is carried", () => {
    const proj = project("strict", UNIT, "\n- **Guards Off**: plan-approval (set by you)");
    approvedPlan(proj);
    addToPlan(proj);
    expect(next(proj).plan_approval?.status).toBe("approved");
    build(proj);
    const request = requestReview(proj);
    expect(request.agent_note).toBe(
      `${dispatchNote(request)} Its brief carries these lines word for word: ${folderLine(request)} ${changeLine(proj)}`,
    );
  });
});

test("a Unit review waits until the newly approved build has started", () => {
  const proj = project("strict");
  approvedPlan(proj);
  build(proj);
  writeFileSync(planPath(proj), planText(proj, [
    ...STEPS.slice(0, 3),
    "Step 4: Clarify the cart comment",
  ], true), "utf-8");
  approve(proj);
  expect(next(proj).plan_approval?.status).toBe("approved");

  const before = readFileSync(planPath(proj), "utf-8");
  const args = [
    LOG, "review", "--stage", "code-generation", "--reviewer", REVIEWER,
    "--iteration", "1", "--unit", UNIT, "--project-dir", proj,
  ];
  let result = run(proj, args);
  if (String(result.stdout).includes('"kind":"print"')) result = run(proj, args);
  const out = `${result.stdout}${result.stderr}`;
  expect(result.status, out).not.toBe(0);
  expect(out).toContain("Start the approved build");
  expect(out).not.toContain("REVIEW_REQUESTED");
  expect(readFileSync(planPath(proj), "utf-8")).toBe(before);

  build(proj);
  expect(requestReview(proj).reviewFile).toBeTruthy();
});

for (const source of ["environment", "local settings"] as const) {
  test(`a solo Unit can be reviewed with the local plan approval hook off via ${source}`, () => {
    const flag = "AIDLC_DISABLE_PLAN_APPROVAL_GUARD";
    const saved = process.env[flag];
    delete process.env[flag];
    try {
      const proj = project("strict");
      approvedPlan(proj);
      if (source === "environment") process.env[flag] = "1";
      else {
        writeFileSync(join(proj, "aidlc.settings.local.json"), JSON.stringify({
          schemaVersion: 1,
          flags: { schemaVersion: 1, bypasses: [flag] },
        }));
      }

      build(proj);
      const plan = planPath(proj);
      writeFileSync(plan, readFileSync(plan, "utf-8").replace(/^- \[ \] Step/gm, "- [x] Step"));
      const completed = readFileSync(plan, "utf-8");
      expect(requestReview(proj).reviewFile).toBeTruthy();
      expect(readFileSync(plan, "utf-8")).toBe(completed);
    } finally {
      if (saved === undefined) delete process.env[flag];
      else process.env[flag] = saved;
    }
  });
}

test("a solo Unit built from a standalone terminal can be reviewed without hook records", () => {
  const presence = "AIDLC_SKIP_HUMAN_PRESENCE_GUARD";
  const saved = process.env[presence];
  process.env[presence] = "1";
  try {
    const proj = project("relaxed");
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, proj);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation" }, proj);
    const configured = run(proj, [
      DISPATCHER, "config", "set", "guard.plan-approval", "off", "--project-dir", proj,
    ]);
    expect(configured.status, `${configured.stdout}${configured.stderr}`).toBe(0);
    mkdirSync(recordDir(proj), { recursive: true });
    writeFileSync(planPath(proj), planText(proj));
    writeFileSync(instructionsPath(proj), INSTRUCTIONS);
    expect(next(proj).plan_approval?.status).toBe("approved");
    expect(hooksNeverRanHere(proj)).toBe(true);
    writeBuildArtifacts(proj);
    expect(requestReview(proj).reviewFile).toBeTruthy();
    expect(hooksNeverRanHere(proj)).toBe(true);
  } finally {
    if (saved === undefined) delete process.env[presence];
    else process.env[presence] = saved;
  }
});

test("a Unit review waits for the build an approval carried into a change request's attempt", () => {
  const proj = project("strict", UNIT, "\n- **Guards Off**: plan-approval (set by you)");
  approvedPlan(proj);
  build(proj);
  writeFileSync(planPath(proj), readFileSync(planPath(proj), "utf-8").replace(/^- \[ \] Step/gm, "- [x] Step"), "utf-8");
  say(proj, "Request changes: say there is one test per part");
  const rejected = run(proj, [
    ORCHESTRATE, "report", "--result", "rejected", "--stage", "code-generation", "--unit", UNIT,
    "--reason", "say there is one test per part", "--project-dir", proj,
  ]);
  expect(rejected.status, `${rejected.stdout}${rejected.stderr}`).toBe(0);
  next(proj);
  writeFileSync(planPath(proj), readFileSync(planPath(proj), "utf-8")
    .replace("- Tests: 3 unit tests", "- Tests: 3 unit tests, one per part"), "utf-8");
  expect(next(proj).plan_approval?.status).toBe("approved");

  const before = readFileSync(planPath(proj), "utf-8");
  const args = [
    LOG, "review", "--stage", "code-generation", "--reviewer", REVIEWER,
    "--iteration", "1", "--unit", UNIT, "--project-dir", proj,
  ];
  let result = run(proj, args);
  if (String(result.stdout).includes('"kind":"print"')) result = run(proj, args);
  const out = `${result.stdout}${result.stderr}`;
  expect(result.status, out).not.toBe(0);
  expect(out).toContain("Start the approved build");
  expect(readFileSync(planPath(proj), "utf-8")).toBe(before);

  build(proj);
  expect(requestReview(proj).reviewFile).toBeTruthy();
});

// Cleared for each case: the runner's own switches, since its presence switch
// lets the check stand aside where no hook ever ran, and the marks of a host this
// run was started from, since with one a terminal is not the person's own. The
// stage's checks are off: the fixture documents are not written for them.
describe("a Unit's review waits only while its approved build is due", () => {
  // What a host puts on the processes it starts: with one of these a terminal does not read as the person's own.
  const HOST_MARKS = /^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_|TERM_PROGRAM$)/i;
  let switches: [string, string | undefined][] = [];

  beforeEach(() => {
    switches = Object.keys(process.env).filter((key) =>
      /^AIDLC_(?:SKIP|DISABLE|ALLOW_DIRECT)_/i.test(key) || HOST_MARKS.test(key)).map((key) => [key, process.env[key]]);
    for (const [key] of switches) delete process.env[key];
    process.env.AIDLC_DISABLE_SENSORS = "1";
  });
  afterEach(() => {
    delete process.env.AIDLC_DISABLE_SENSORS;
    for (const [key, value] of switches) process.env[key] = value;
  });

  test("a solo Unit's review goes ahead at the person's own terminal after a chat, and waits in the chat", () => {
    const env = { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", AIDLC_TEST_CONFIG_TTY: undefined } as Record<string, string | undefined>;
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    const set = (values: Record<string, string | undefined>): void => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    set(env);
    try {
      const proj = project("relaxed", UNIT, "\n- **Plan Approval**: off (set by you)");
      appendAuditEntry("STAGE_STARTED", { Stage: "code-generation" }, proj);
      mkdirSync(recordDir(proj), { recursive: true });
      writeFileSync(planPath(proj), planText(proj));
      writeFileSync(instructionsPath(proj), INSTRUCTIONS);
      expect(next(proj).plan_approval?.status).toBe("approved");
      writeBuildArtifacts(proj);
      // A chat opened once: one hook left its heartbeat in this work.
      const health = hooksHealthDir(proj);
      mkdirSync(health, { recursive: true });
      writeFileSync(join(health, "session-start.last"), `${new Date().toISOString()}\n`);
      expect(hooksNeverRanHere(proj)).toBe(false);
      expect(() => requestReview(proj)).toThrow("Start the approved build");
      set({ AIDLC_TEST_CONFIG_TTY: "1" });
      expect(requestReview(proj).reviewFile).toBeTruthy();
    } finally {
      set(saved);
    }
  });
});

describe("every other review request carries the folder line and nothing more", () => {
  test("strict, the person approved the changed plan when asked again: only the folder line", () => {
    const proj = project("strict");
    approvedPlan(proj);
    addToPlan(proj);
    approve(proj);
    expect(next(proj).plan_approval?.status).toBe("approved");
    build(proj);
    const request = requestReview(proj);
    expect(request.agent_note).toBe(folderNote(request));
    expect(request.keys).toEqual(MAIN_KEYS);
  });

  test("off, nothing changed since the approval but the ticked boxes: only the folder line", () => {
    const proj = project("off");
    approvedPlan(proj);
    build(proj);
    writeFileSync(planPath(proj), planText(proj, STEPS, true), "utf-8");
    const request = requestReview(proj);
    expect(request.agent_note).toBe(folderNote(request));
    expect(request.keys).toEqual(MAIN_KEYS);
  });

  test("off, built on the changed plan, then the check switched back on before the review: only the folder line", () => {
    const proj = project("off");
    approvedPlan(proj);
    addToPlan(proj);
    build(proj);
    const state = readFileSync(seededStateFile(proj), "utf-8");
    writeFileSync(seededStateFile(proj), state.replace(
      "- **Guard Policy**: off (set by you)",
      "- **Guard Policy**: off (set by you)\n- **Guards On**: plan-approval (set by you)",
    ), "utf-8");
    const request = requestReview(proj);
    expect(request.agent_note).toBe(folderNote(request));
  });
});

describe("every review request hands over its review file with the fact that its folder is made", () => {
  test("the brief carries the review file and that its folder already exists, and the folder is there", () => {
    const proj = project("off");
    approvedPlan(proj);
    build(proj);
    writeFileSync(planPath(proj), planText(proj, STEPS, true), "utf-8");
    const request = requestReview(proj);
    expect(existsSync(dirname(join(proj, request.reviewFile))), request.reviewFile).toBe(true);
    expect(request.agent_note).toBe(
      `Dispatch ${REVIEWER} as a subagent and have it write ${request.reviewFile}: that file is the reviewer's, so ` +
        `never write it yourself and never stand in for it. When its verdict is back, record it with ` +
        `\`${request.recordVerdict}\`. Its brief carries this line word for word: Your review file is ` +
        `${request.reviewFile} (its folder already exists).`,
    );
  });
});

describe("the lines a reviewer's brief carries", () => {
  const base = "Dispatch r as a subagent and have it write f: that file is the reviewer's, so never write it yourself " +
    "and never stand in for it. When its verdict is back, record it with `v`.";

  test("none, one and two lines", () => {
    expect(reviewRequestNote("r", "f", "v")).toBe(base);
    expect(reviewRequestNote("r", "f", "v", null, ["A."])).toBe(`${base} Its brief carries this line word for word: A.`);
    expect(reviewRequestNote("r", "f", "v", null, ["A.", "B."])).toBe(
      `${base} Its brief carries these lines word for word: A. B.`,
    );
  });
});
