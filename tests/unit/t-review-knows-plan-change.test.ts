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
//   - beside another open work's line, both lines are carried;
//   - a solo Unit's review waits while its approved build is due and has not
//     started, and goes ahead where none is due or no hook can record a start;
//   - an agent that says the person asked for it, and names no message, hears
//     which of theirs can stand for it, when a send-back used that message.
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
import {
  auditBlockField, hooksHealthDir, hooksNeverRanHere, readAuditShardEvents, sourceBaselineAuditFields,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { reviewRequestNote } from "../../dist/claude/.claude/tools/aidlc-directive.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const POSTURE = join(AIDLC_SRC, "tools", "aidlc-testing-posture.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const GUARD = join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const JUMP = join(AIDLC_SRC, "tools", "aidlc-jump.ts");
const BOLT = join(AIDLC_SRC, "tools", "aidlc-bolt.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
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

// The gate as a chat walks it: the real `next`, `report`, human-turn hook and
// plan-approval guard. Cleared for each case: the runner's own switches, since
// its presence switch lets the check stand aside where no hook ever ran, and
// the marks of a host this run was started from, since with one a terminal is
// not the person's own. The stage's checks are off: the fixture documents are
// not written for them.
describe("a Unit's review waits only while its approved build is due", () => {
  type Step = {
    kind?: string; unit?: string; gate?: unknown; ask_type?: string; message?: string;
    plan_approval?: { status?: string };
  };
  const OFF = "\n- **Plan Approval**: off (set by you)";
  const ONE_BY_ONE = "\n- **Construction Checkpoints**: enabled\n- **Construction Iteration**: unit-major" +
    "\n- **Construction Execution**: serial\n- **Unit Ownership**: solo";
  const CHANGE = "Request changes: say there is one test per part";
  const TICKED = STEPS.length;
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

  // A notice line can come before the step.
  function lastStep(out: string): Step {
    const steps = out.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Step)
      .filter((entry) => entry.kind !== undefined);
    expect(steps.length, out).toBeGreaterThan(0);
    return steps[steps.length - 1];
  }

  function step(proj: string, args: string[] = [], more: NodeJS.ProcessEnv = {}): Step {
    return lastStep(runOrchestrateNext(ORCHESTRATE, proj, args, { env: { ...env(proj), ...more } }).stdout);
  }

  function ran(proj: string, args: string[]): string {
    const result = run(proj, [...args, "--project-dir", proj]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    return String(result.stdout);
  }

  function report(proj: string, result: string, args: string[] = []): Step {
    return lastStep(ran(proj, [ORCHESTRATE, "report", "--stage", "code-generation", "--result", result, ...args]));
  }

  function atCodeGeneration(extraState = "", chat = true): string {
    const proj = project("strict", UNIT, extraState);
    if (extraState.includes(ONE_BY_ONE)) {
      const state = seededStateFile(proj);
      writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \[x\] (\S+) \u2014 EXECUTE$/gm, "- [S] $1 \u2014 SKIP"));
    }
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, proj);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", ...sourceBaselineAuditFields(proj, "code-generation") }, proj);
    if (chat) say(proj, "start code generation");
    return proj;
  }

  function planned(proj: string, planApproval: "on" | "off", more: NodeJS.ProcessEnv = {}): void {
    if (planApproval === "on") {
      approvedPlan(proj);
      return;
    }
    mkdirSync(recordDir(proj), { recursive: true });
    writeFileSync(planPath(proj), planText(proj), "utf-8");
    writeFileSync(instructionsPath(proj), INSTRUCTIONS, "utf-8");
    expect(step(proj, [], more).plan_approval?.status).toBe("approved");
  }

  const ticks = (proj: string): number => (readFileSync(planPath(proj), "utf-8").match(/^- \[x\] Step/gm) ?? []).length;

  function tick(proj: string): void {
    writeFileSync(planPath(proj), readFileSync(planPath(proj), "utf-8").replace(/^- \[ \] Step/gm, "- [x] Step"), "utf-8");
    expect(ticks(proj)).toBe(TICKED);
  }

  function built(proj: string): void {
    build(proj);
    tick(proj);
  }

  function verdict(proj: string, reviewFile: string): void {
    mkdirSync(dirname(join(proj, reviewFile)), { recursive: true });
    writeFileSync(join(proj, reviewFile), `**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n` +
      "### Findings\n\nNo blocking findings.\n", "utf-8");
    expect(ran(proj, [
      LOG, "review", "--stage", "code-generation", "--reviewer", REVIEWER, "--iteration", "1", "--unit", UNIT,
      "--verdict", "READY",
    ])).toContain('"emitted":"REVIEW_COMPLETED"');
  }

  const reviewed = (proj: string): void => verdict(proj, requestReview(proj).reviewFile);

  // The reviewer saves its test output in the project: a write the guard reads
  // as the build starting, when none has.
  function reviewerShell(proj: string): void {
    const seen = run(proj, [GUARD], JSON.stringify({
      hook_event_name: "PreToolUse", session_id: SESSION, cwd: proj, tool_name: "Bash",
      tool_input: { command: "bun test src/ 2>&1 | tee test-output.txt" },
    }));
    expect(seen.status, String(seen.stderr)).toBe(0);
  }

  function gateShown(proj: string): void {
    expect(step(proj)).toMatchObject({ kind: "run-stage", unit: UNIT, gate: true });
    expect(report(proj, "awaiting-approval").message).toContain("Recorded awaiting-approval");
  }

  function approved(proj: string): void {
    say(proj, "Approve");
    expect(report(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
  }

  /** The person's Request Changes, and the plan revised for it with the last build's ticks still on it. */
  function sentBack(proj: string, args: string[] = [], words = CHANGE): void {
    say(proj, words);
    // Records keep whole seconds: the send-back comes in a later one than the message it came in.
    Bun.sleepSync(1100);
    const answer = report(proj, "rejected", ["--unit", UNIT, "--reason", "say there is one test per part", ...args]);
    const reopen = /reopen --target \S+ --stages \S+ --units \S+ --scope \S+ --via change/.exec(answer.message ?? "")?.[0];
    if (reopen !== undefined) ran(proj, [JUMP, ...reopen.split(" ")]);
    expect(step(proj).plan_approval?.status).toBe("revise");
    writeFileSync(planPath(proj), readFileSync(planPath(proj), "utf-8")
      .replace("- Tests: 3 unit tests", "- Tests: 3 unit tests, one per part"), "utf-8");
    expect(ticks(proj)).toBe(TICKED);
  }

  function sentBackAtTheGate(proj: string, words = CHANGE): void {
    gateShown(proj);
    sentBack(proj, ["--user-input", words], words);
  }

  function earlyRequestWaits(proj: string): void {
    expect(() => requestReview(proj)).toThrow("Start the approved build");
    expect(ticks(proj)).toBe(TICKED);
  }

  test("sent back with Units one by one: the request waits for the build, and the reviewer's own command does not cost the review", () => {
    const proj = atCodeGeneration(ONE_BY_ONE);
    expect(step(proj).ask_type).toBe("project-type");
    say(proj, "No, it is a new project");
    ran(proj, [UTILITY, "reclassify", "--project-type", "greenfield"]);
    say(proj, "Review each checkpoint");
    ran(proj, [BOLT, "set-autonomy", "--mode", "gated"]);
    planned(proj, "on");
    built(proj);
    sentBack(proj);
    approve(proj);
    expect(step(proj)).toMatchObject({ kind: "run-stage", unit: UNIT, gate: false, plan_approval: { status: "approved" } });

    earlyRequestWaits(proj);
    built(proj);
    const request = requestReview(proj);
    reviewerShell(proj);
    expect(ticks(proj)).toBe(TICKED);
    verdict(proj, request.reviewFile);
  });

  // `next` shows the stage gate here, though the build is still due.
  for (const planApproval of ["on", "off"] as const) {
    test(`sent back at the stage gate, Plan Approval ${planApproval}: the request waits, and a build at the gate lets it through`, () => {
      const proj = atCodeGeneration(planApproval === "off" ? OFF : "");
      planned(proj, planApproval);
      built(proj);
      reviewed(proj);
      sentBackAtTheGate(proj);
      if (planApproval === "on") approve(proj);
      expect(step(proj)).toMatchObject({ kind: "run-stage", unit: UNIT, gate: true, plan_approval: { status: "approved" } });

      earlyRequestWaits(proj);
      built(proj);
      reviewed(proj);
      step(proj);
      expect(report(proj, "revised").message).toContain("Recorded revised");
      approved(proj);
    });
  }

  for (const planApproval of ["on", "off"] as const) {
    test(`reopened at the stage gate to look at it again, Plan Approval ${planApproval}: the kept Unit is reviewed without being built again`, () => {
      const proj = atCodeGeneration(planApproval === "off" ? OFF : "");
      planned(proj, planApproval);
      built(proj);
      reviewed(proj);
      gateShown(proj);
      approved(proj);
      const kept = readFileSync(planPath(proj), "utf-8");
      // Records keep whole seconds: the reopen comes in a later one than the approval.
      Bun.sleepSync(1100);
      say(proj, "I did not mean to approve that, show me code generation again");
      let reopened = step(proj, ["--stage", "code-generation"]);
      if (planApproval === "on") {
        expect(reopened.ask_type).toBe("plan-approval");
        say(proj, "approve");
        ran(proj, [LOG, "answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]);
        reopened = step(proj);
      }
      expect(reopened).toMatchObject({ kind: "run-stage", unit: UNIT, gate: true });

      reviewed(proj);
      expect(readFileSync(planPath(proj), "utf-8")).toBe(kept);
      // No build is due here, so no request says it came before one.
      const asked = readAuditShardEvents(proj).filter((row) => row.event === "REVIEW_REQUESTED");
      expect(asked.map((row) => auditBlockField(row.block, "Before Build"))).toEqual([null, null]);
      gateShown(proj);
      approved(proj);
    });
  }

  /** Sent back at the stage gate and approved again: the build is due and has not started. */
  function buildDueAtTheGate(): string {
    const proj = atCodeGeneration();
    planned(proj, "on");
    built(proj);
    reviewed(proj);
    sentBackAtTheGate(proj);
    approve(proj);
    expect(step(proj).plan_approval?.status).toBe("approved");
    return proj;
  }

  // The agent's own command in the person's chat.
  function requestInChat(proj: string, ...more: string[]) {
    return spawnSync(BUN, [
      LOG, "review", "--stage", "code-generation", "--reviewer", REVIEWER, "--iteration", "1", "--unit", UNIT, ...more,
      "--project-dir", proj,
    ], {
      cwd: proj, env: { ...env(proj), AIDLC_SESSION_OVERRIDE: SESSION }, encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
  }

  function namesTheBuildOnly(stderr: string): void {
    const { error } = JSON.parse(stderr) as { error: string };
    expect(error.replace(/`[^`]+ next`/, "`<next>`")).toBe(
      `Start the approved build for Unit "${UNIT}" before requesting its review. Run \`<next>\`, dispatch the developer ` +
        "for this Unit even when that step is the stage gate, then request the review again.",
    );
  }

  const turns = (proj: string): string[] => readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN")
    .map((row) => auditBlockField(row.block, "Message Id") as string);

  const requests = (proj: string): string[] => readAuditShardEvents(proj)
    .filter((row) => row.event === "REVIEW_REQUESTED").map((row) => row.block);

  test("the refusal names the build at the step next hands out, and no other way while the person asked for no review", () => {
    const proj = buildDueAtTheGate();
    // Their approval was of the plan: it does not say they asked for a review.
    const own = requestInChat(proj);
    expect(own.status, own.stdout).not.toBe(0);
    namesTheBuildOnly(own.stderr);
  });

  test("a review the person asks for goes ahead before the build starts, on the message they asked in", () => {
    const proj = buildDueAtTheGate();
    const words = `have the reviewer look at ${UNIT} again`;
    say(proj, words);
    const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
    const message = auditBlockField(turn?.block ?? "", "Message Id") as string;
    // The flag alone names no message: the refusal names the one to add.
    const unnamed = requestInChat(proj, "--person-asked");
    expect(unnamed.status, unnamed.stdout).not.toBe(0);
    expect(unnamed.stderr).toContain("If the person asked for this review, run the same command again with --person-asked --message <id>");
    expect(unnamed.stderr).toContain(`${message}, sent `);

    const recorded = requestInChat(proj, "--person-asked", "--message", message);
    expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
    const row = readAuditShardEvents(proj).filter((entry) => entry.event === "REVIEW_REQUESTED").at(-1)?.block ?? "";
    expect(auditBlockField(row, "Person Asked")).toBe("true");
    expect(auditBlockField(row, "Person Reply")).toBe(words);
    const line = recorded.stdout.split("\n").find((entry) => entry.includes('"emitted":"REVIEW_REQUESTED"'));
    expect(line, recorded.stdout).toBeDefined();
    verdict(proj, String((JSON.parse(line as string) as { reviewFile: string }).reviewFile));
  });

  // Recording the send-back uses the message it came in, so no unused word of
  // theirs is left when that same message asked for the review.
  const BOTH_IN_ONE = "Say there is one test per part, and have the reviewer look at the plan before it is built again";
  for (const before of [undefined, "Is the cart part of this Unit?"]) {
    test(`one message sends the Unit back and asks for the review, with no plan approval after it${before === undefined ? "" : ", and a remark before it"}: the refusal names what they sent since the last review`, () => {
      const proj = atCodeGeneration(OFF);
      planned(proj, "off");
      built(proj);
      reviewed(proj);
      const old = turns(proj);
      if (before !== undefined) {
        say(proj, before);
        // The refusal names the newest message first, and records keep whole seconds: the two come in two of them.
        Bun.sleepSync(1100);
      }
      sentBackAtTheGate(proj, BOTH_IN_ONE);
      expect(step(proj)).toMatchObject({ kind: "run-stage", unit: UNIT, gate: true, plan_approval: { status: "approved" } });
      const sent = turns(proj).slice(old.length);
      expect(sent.length).toBe(before === undefined ? 1 : 2);

      namesTheBuildOnly(requestInChat(proj).stderr);
      for (const [pass, command] of [["1", "the same command"], ["2", "the same command at --iteration 1"]]) {
        const unnamed = requestInChat(proj, "--iteration", pass, "--person-asked");
        expect(unnamed.status, unnamed.stdout).not.toBe(0);
        const { error } = JSON.parse(unnamed.stderr) as { error: string };
        expect(error.replace(/ \(sent [^)]+\)/g, "")).toStartWith(
          `If their message ${[...sent].reverse().join(" or ")} asked for it, run ${command} with --message <id>. ` +
            `Otherwise: Start the approved build for Unit "${UNIT}" before requesting its review. `,
        );
      }

      const asked = requests(proj).length;
      const recorded = requestInChat(proj, "--person-asked", "--message", sent.at(-1) as string);
      expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
      expect(requests(proj).length).toBe(asked + 1);
      expect(auditBlockField(requests(proj).at(-1) ?? "", "Person Asked")).toBe("true");

      // That review was asked after what they sent: it asks for no second one.
      namesTheBuildOnly(requestInChat(proj, "--person-asked").stderr);
    });
  }

  for (const later of [undefined, "How long will this take?"]) {
    test(`a review recorded on the message that sent the Unit back keeps that message and their words${later === undefined ? "" : ", not those of a later remark"}`, () => {
      const proj = atCodeGeneration(OFF);
      planned(proj, "off");
      built(proj);
      reviewed(proj);
      sentBackAtTheGate(proj, BOTH_IN_ONE);
      expect(step(proj).plan_approval?.status).toBe("approved");
      const message = turns(proj).at(-1) as string;
      if (later !== undefined) say(proj, later);
      const recorded = requestInChat(proj, "--person-asked", "--message", message);
      expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
      const row = requests(proj).at(-1) ?? "";
      expect(["Person Asked", "Person Reply", "Message Id", "Message Ids"].map((field) => auditBlockField(row, field)))
        .toEqual(["true", BOTH_IN_ONE, message, null]);
    });
  }

  test("sent back and the changed plan approved after it: the refusal names that approval alone, since two decisions have used the other", () => {
    const proj = buildDueAtTheGate();
    const [sentBackIn, approvedIn] = turns(proj).slice(-2);
    const unnamed = requestInChat(proj, "--person-asked");
    expect(turns(proj).filter((id) => unnamed.stderr.includes(id))).toEqual([approvedIn]);
    const named = requestInChat(proj, "--person-asked", "--message", sentBackIn);
    expect(named.status, named.stdout).not.toBe(0);
    expect(named.stderr).toContain("so it is spent");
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
      // A chat worked here once: the hook before its shell calls left its heartbeat in this work.
      const health = hooksHealthDir(proj);
      mkdirSync(health, { recursive: true });
      writeFileSync(join(health, "plan-approval-guard.last"), `${new Date().toISOString()}\n`);
      expect(hooksNeverRanHere(proj)).toBe(false);
      expect(() => requestReview(proj)).toThrow("Start the approved build");
      set({ AIDLC_TEST_CONFIG_TTY: "1" });
      expect(requestReview(proj).reviewFile).toBeTruthy();
    } finally {
      set(saved);
    }
  });

  test("no hook ever ran for the work, the presence guard left on: the review goes ahead", () => {
    const proj = atCodeGeneration(OFF, false);
    planned(proj, "off", { AIDLC_UNATTENDED: "1" });
    writeBuildArtifacts(proj);
    tick(proj);
    expect(hooksNeverRanHere(proj)).toBe(true);
    reviewed(proj);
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
