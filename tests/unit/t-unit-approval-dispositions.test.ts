// covers: audit:GATE_APPROVED, audit:GATE_REJECTED, subcommand:aidlc-bolt:checkpoint, subcommand:aidlc-orchestrate:next,
// subcommand:aidlc-orchestrate:report, subcommand:aidlc-log:review, function:approvalDispositionField,
// function:rejectedFindingDispositionField, function:gateOpenPointsLine
//
// #2208 part 2: what the record says about a Unit's open review findings when
// Construction approves it. The Unit's own approval records them: Left open
// when the person approved the Unit without naming them, Approved autonomously
// when nobody did (neither is a decision, so the finding stays open for the
// next review). The stage's own row the engine writes after every Unit is
// approved records none of them, and a stage approval nobody gave records
// Approved autonomously. No question, step or refusal changes for the person;
// a finding the person accepted at a Unit's checkpoint is not put to them
// again when the Unit is asked about again. A finding the person names as they
// decide the Unit (a fix asked for, an acceptance, a rejection, a reopening) is
// recorded on its row as at a stage's gate, on its approval or its rejection.
//
// What the person reads before that approval: `ask` hands on the line a
// stage's gate says of the points a plain Approve leaves open, over every
// review of the Unit, each point with its stage and what it says (the line may be
// all the person reads of those reviews), and nothing when none is open. In
// Claude Code's terminal the question box shows it under the question, since a
// line under the call of `ask` was a page away by the time the box opened; past
// the box's room it is shown under that call. Everywhere else the agent says it,
// and the review brief keeps its own sentence on what a plain Approve leaves open.
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, resetAidlcEnv,
  runOrchestrateNext, seedAidlcMemory, seedBoltDag, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename, auditBlockField, findStageBySlug, latestMainWorkflowStageRunFloorForProject,
  readAllAuditShards, readAuditShardEvents, type AuditShardEvent,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { mintProtectedQuestion } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { addPendingPersonLines, pendingPersonLines, pendingPersonLinesPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import {
  readReviewArtifactContexts, renderFindingsContext, REVIEW_FINDING_DISPOSITIONS_FIELD, unitLineGoesInBox,
} from "../../dist/claude/.claude/tools/aidlc-review-brief.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});
const STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];
// The state file's separator between a stage slug and its action.
const SEPARATOR = "\u2014";

type Options = {
  scope?: "classic" | "feature";
  iteration?: "unit-major" | "stage-major";
  autonomous?: boolean;
  policy?: "off" | "strict";
};

// Classic (feature with Code Review as each Unit's last stage), two Units,
// advisory reviews (one pass per stage), checkpoints on.
const FEATURE_STAGES = [...STAGES, "code-review"];
function fixture(options: Options = {}) {
  const scope = options.scope ?? "classic";
  const stages = scope === "feature" ? FEATURE_STAGES : STAGES;
  const p = createTestProject();
  projects.push(p);
  seedAidlcMemory(p);
  writeFileSync(seededStateFile(p), `# AI-DLC State Tracking
## Project Information
- **Project**: Unit approval dispositions
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: ${scope}
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: ${options.iteration ?? "unit-major"}
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: ${options.autonomous ? "autonomous" : "gated"}
- **Unit Ownership**: solo
- **Review Override**: advisory
- **Guard Policy**: ${options.policy ?? "off"} (set by you)
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${stages.map((stage) => `- [${stage === "functional-design" ? "-" : " "}] ${stage} ${SEPARATOR} EXECUTE`).join("\n")}
- [ ] build-and-test ${SEPARATOR} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`);
  seedBoltDag(p, ["alpha", "beta"]);
  mkdirSync(join(p, "src"), { recursive: true });
  for (const unit of ["alpha", "beta"]) {
    writeFileSync(join(p, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
  }
  appendAuditEntry("WORKFLOW_STARTED", { Scope: scope }, p);
  if (options.autonomous) appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, p);
  return p;
}

function tool(p: string, name: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(process.execPath, [
    join(AIDLC_SRC, `tools/aidlc-${name}.ts`), ...args, "--project-dir", p,
  ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  return { status: result.status, stdout: result.stdout, out: `${result.stdout}${result.stderr}` };
}

function human(p: string, prompt: string, session: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_UNATTENDED;
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8", cwd: p, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

type Beat = {
  kind: string; stage: string; unit?: string; gate?: boolean;
  construction_policy?: { completion_only?: boolean; human_completion_required?: boolean };
  construction_checkpoint?: {
    unit: string; ready?: boolean; human_required?: boolean;
    rereview?: { stage: string; iteration: number; command: string };
  };
};

function next(p: string): Beat {
  const result = runOrchestrateNext(join(AIDLC_SRC, "tools/aidlc-orchestrate.ts"), p);
  expect(result.directive, result.stderr).not.toBeNull();
  return result.directive as Beat;
}

// `length` pads the command to that many characters.
function recordCommand(p: string, length = 0) {
  if (readFileSync(seededStateFile(p), "utf-8").includes("- **Construction Verification Command**:")) return;
  const script = join(seededRecordDir(p), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); for(const unit of ['alpha','beta']) if(!fs.readFileSync('src/'+unit+'.ts','utf8').includes(unit))process.exit(1);");
  const quote = (value: string) => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const run = `${quote(process.execPath)} ${quote(script)}`;
  const command = length === 0 ? run : `${run} ${"x".repeat(length - run.length - 1)}`;
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command, "--session", "t-dispositions-command"];
  const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
  const decision = tool(p, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"], env);
  expect(decision.status, decision.out).toBe(0);
  human(p, "Approve", "t-dispositions-command");
  for (const [name, args] of [["log", ["answer", ...identity, "--details", "Approve"]], ["state", ["set-construction-verification-command", command]]] as const) {
    const result = tool(p, name, [...args], env);
    expect(result.status, result.out).toBe(0);
  }
}

function checkpoint(p: string, unit: string, args: string[], env?: NodeJS.ProcessEnv) {
  return tool(p, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", ...args], env);
}

function checkpointed(p: string, unit: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = checkpoint(p, unit, args, env);
  expect(result.status, result.out).toBe(0);
  return JSON.parse(result.stdout);
}

// The Unit's checkpoint verified and, when the person decides it, asked in
// the session this returns.
function askUnit(p: string, unit: string, autonomous: boolean): string {
  const session = verifyUnit(p, unit, autonomous);
  if (!autonomous) checkpointed(p, unit, ["--action", "ask", "--session", session]);
  return session;
}

function verifyUnit(p: string, unit: string, autonomous: boolean): string {
  recordCommand(p);
  const verified = checkpointed(p, unit, ["--action", "verify"]);
  expect(verified.errors).toEqual([]);
  expect(verified.verified).toBe(true);
  expect(verified.human_required).toBe(!autonomous);
  return `t-dispositions-${unit}`;
}

// The Unit's checkpoint verified and asked by a chat of Claude Code that enters
// as `entrypoint` (its terminal is cli), and what `ask` returned to the agent.
function askedFrom(p: string, unit: string, entrypoint: "cli" | "sdk-ts") {
  const session = verifyUnit(p, unit, false);
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_ENTRYPOINT: entrypoint };
  delete env.AIDLC_UNATTENDED;
  return { session, env, asked: checkpointed(p, unit, ["--action", "ask", "--session", session], env) as Record<string, unknown> };
}

// What the shell hook after a command shows the person, as Claude Code runs it.
function shownAfterShell(p: string, session: string, env: NodeJS.ProcessEnv): string {
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "rebuild-stage-graph"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p,
    env: { ...env, AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p },
    input: JSON.stringify({
      hook_event_name: "PostToolUse", session_id: session, tool_name: "Bash", tool_input: { command: "git status --short" },
      tool_response: { stdout: "", stderr: "", interrupted: false },
    }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout;
}

// What Claude Code's hooks print around the chat's question box and at its turn's end.
function hookRuns(p: string, session: string, env: NodeJS.ProcessEnv, name: string, payload: object) {
  return spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", name], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p,
    env: { ...env, AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p },
    input: JSON.stringify({ session_id: session, cwd: p, ...payload }),
  });
}

function hookPrints(p: string, session: string, env: NodeJS.ProcessEnv, name: string, payload: object): string {
  const result = hookRuns(p, session, env, name, payload);
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

const UNIT_QUESTION = "Verified with `bun check.cjs` (exit 0). Approve this completed alpha?";
const boxOf = (question = UNIT_QUESTION, labels = ["Approve", "Request Changes"]) => ({
  question, header: "Approval", multiSelect: false, options: labels.map((label) => ({ label, description: `${label} it` })),
});

// The box as Claude Code shows it, after the hook before it: as the agent wrote it when the hook prints nothing.
function shownBox(p: string, session: string, env: NodeJS.ProcessEnv, box = boxOf()): ReturnType<typeof boxOf> {
  const result = hookRuns(p, session, env, "guard-tool-call", {
    hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [box] },
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(result.stderr).toBe("");
  const printed = result.stdout.trim();
  if (printed === "") return box;
  const { hookSpecificOutput: { updatedInput, permissionDecision } } = JSON.parse(printed);
  expect(permissionDecision).toBeUndefined();
  return updatedInput.questions[0];
}

// The hook's answer where it turns the box away: a deny with a sentence for the agent, and no box of its own.
function turnedAway(p: string, session: string, env: NodeJS.ProcessEnv, box: ReturnType<typeof boxOf>, more: object = {}): Record<string, unknown> {
  const result = hookRuns(p, session, env, "guard-tool-call", {
    hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [box] }, ...more,
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(2);
  const { hookSpecificOutput: { permissionDecisionReason: said, ...deny }, ...stop } = JSON.parse(result.stdout);
  expect(deny).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return { said, ...stop };
}

const tooLong = (room: number): string =>
  `With the open review points this question is too long for one box. Ask one question of at most ${room} characters, ` +
  "with the same choices; say the rest in the chat.";
const questionOf = (length: number): string => `${"The report of this Unit. ".repeat(100)}`.slice(0, length - UNIT_QUESTION.length) + UNIT_QUESTION;

function answersBox(p: string, session: string, env: NodeJS.ProcessEnv, box: ReturnType<typeof boxOf>, answer: string): void {
  const human: NodeJS.ProcessEnv = { ...env };
  delete human.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  hookPrints(p, session, human, "record-human-turn", {
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [box] },
    tool_response: { questions: [box], answers: { [box.question]: answer } },
  });
}

const turnEnds = (p: string, session: string, env: NodeJS.ProcessEnv): string =>
  hookPrints(p, session, env, "continue-workflow", { hook_event_name: "Stop", stop_hook_active: true });

// Once the Unit is approved: not under the next question the agent logs, and not when the turn ends.
function saysNothingMore(p: string, session: string, env: NodeJS.ProcessEnv): void {
  const logged = tool(p, "log", ["decision", "--stage", "functional-design", "--session", session,
    "--decision", "Should beta use the same store?", "--options", "Yes,No"], env);
  expect(logged.status, logged.out).toBe(0);
  expect(logged.out).not.toContain("The review left");
  expect(shownAfterShell(p, session, env)).toBe("");
  expect(turnEnds(p, session, env)).toBe("");
}

function briefShown(p: string, env: NodeJS.ProcessEnv, stage = "code-generation"): string {
  const shown = tool(p, "review-brief", ["review", "--stage", stage, "--why", "first", "--unit", "alpha"], env);
  expect(shown.status, shown.out).toBe(0);
  return shown.stdout;
}

const unitQuestionsAsked = (p: string): number => readAuditShardEvents(p).filter((row) =>
  row.event === "DECISION_RECORDED" && auditBlockField(row.block, "Checkpoint") === "Construction Unit Approval").length;

// The Unit's checkpoint, as the conductor runs it: the person's Approve, or the
// approval Construction records on its own when the person let it run.
function approveUnit(p: string, unit: string, autonomous: boolean, named: string[] = []) {
  const session = askUnit(p, unit, autonomous);
  if (autonomous) {
    expect(checkpointed(p, unit, ["--action", "approve"]).approved).toBe(true);
    return;
  }
  human(p, named.length > 0 ? "Approve, and I'm fine with R-01 as it is" : "Approve", session);
  expect(checkpointed(p, unit, ["--action", "approve", "--session", session, "--user-input", "Approve", ...named]).approved).toBe(true);
}

// The Unit's reviewed document of a stage, which its findings are recorded against.
function stageArtifact(p: string, slug: string, unit: string): string {
  const stage = findStageBySlug(slug)!;
  const document = join(seededRecordDir(p), "construction", unit, slug,
    artifactFilename(stage.review_artifact ?? stage.produces![0]));
  return relative(p, document).replaceAll("\\", "/");
}

// One review through the logger, as a real run records it: the request, the
// reviewer's report in the slot it names, then the verdict. `open` is the one
// Major finding the review raises, and `minor` the one Minor (the review still
// says READY); `still` reports R-01 as still applying, and `fixed` as fixed.
function reviewThroughLog(
  p: string, slug: string, unit: string, iteration: number,
  report: { open?: string; minor?: string; still?: boolean; fixed?: boolean } = {},
) {
  const reviewer = findStageBySlug(slug)!.reviewer!;
  const args = ["review", "--stage", slug, "--reviewer", reviewer, "--unit", unit, "--iteration", String(iteration)];
  const requested = tool(p, "log", args);
  expect(requested.status, requested.out).toBe(0);
  const request = JSON.parse(requested.stdout.trim().split(/\r?\n/).at(-1)!) as { recovery?: string; reviewFile: string };
  const verdict = report.open !== undefined || report.still ? "NOT-READY" : "READY";
  mkdirSync(dirname(join(p, request.reviewFile)), { recursive: true });
  writeFileSync(join(p, request.reviewFile), [
    `**Verdict:** ${verdict}`, `**Reviewer:** ${reviewer}`, `**Iteration:** ${iteration}`, "",
    "### Findings", "",
    "**Prior findings**", "", "| ID | Now | Severity | Note |", "|---|---|---|---|",
    ...(report.still ? ["| R-01 | Still applies | Major | The rule is still not covered. |"] : []),
    ...(report.fixed ? ["| R-01 | Fixed | | Covered now. |"] : []), "",
    "**New findings**", "", "| Severity | Location | Finding | Required action |", "|---|---|---|---|",
    ...(report.open !== undefined
      ? [`| Major | ${stageArtifact(p, slug, unit)} > ${report.open} | It is not covered. | Cover it. |`]
      : []),
    ...(report.minor !== undefined
      ? [`| Minor | ${stageArtifact(p, slug, unit)} > ${report.minor} | The name says too little. | Rename it. |`]
      : []),
    "",
  ].join("\n"));
  const recorded = tool(p, "log", [...args, "--verdict", verdict]);
  expect(recorded.status, recorded.out).toBe(0);
  return request;
}

// A Unit built as a run records it: each stage's outputs, its review through
// the logger, then its completion. Alpha's Functional Design review leaves one
// Major finding open, R-01.
function buildUnit(p: string, unit: string, stages = STAGES, open: Record<string, string> = {}) {
  buildReviewed(p, unit, stages, {
    ...Object.fromEntries(Object.entries(open).map(([slug, said]) => [slug, { open: said }])),
    ...(unit === "alpha" ? { "functional-design": { open: "rule 3" } } : {}),
  });
}

function buildReviewed(
  p: string, unit: string, stages: readonly string[], reports: Record<string, { open?: string; minor?: string }>,
) {
  for (const slug of stages) {
    const stage = findStageBySlug(slug)!;
    const output = join(seededRecordDir(p), "construction", unit, slug);
    mkdirSync(output, { recursive: true });
    for (const name of stage.produces ?? []) {
      writeFileSync(join(output, artifactFilename(name)), `# ${unit} ${name}\n`);
    }
    if (stage.workspace_requires) {
      writeFileSync(join(output, "source-manifest.json"), JSON.stringify({
        stage: slug, unit, version: 1, writes: [{ path: `src/${unit}.ts` }],
      }));
    }
    reviewThroughLog(p, slug, unit, 1, reports[slug] ?? {});
    const floor = latestMainWorkflowStageRunFloorForProject(p, slug, true, unit);
    appendAuditEntry("UNIT_COMPLETED", { Stage: slug, Unit: unit, "Run floor": floor }, p);
  }
}

// An edit to the Unit's first document of a stage, as the write hook records it.
function editDocument(p: string, slug: string, unit: string) {
  const document = join(p, stageArtifact(p, slug, unit));
  writeFileSync(document, `${readFileSync(document, "utf-8")}\nRule 3 is covered by the retry test.\n`);
  appendAuditEntry("ARTIFACT_UPDATED", { File: stageArtifact(p, slug, unit), Stage: slug, Unit: unit }, p);
}

function approvals(p: string): AuditShardEvent[] {
  return readAuditShardEvents(p).filter((row) => row.event === "GATE_APPROVED");
}

function unitApprovals(p: string, unit: string): AuditShardEvent[] {
  return approvals(p).filter((row) => auditBlockField(row.block, "Unit") === unit);
}

function unitRejections(p: string, unit: string): AuditShardEvent[] {
  return readAuditShardEvents(p).filter((row) =>
    row.event === "GATE_REJECTED" && auditBlockField(row.block, "Unit") === unit);
}

function stageApprovals(p: string, slug: string): AuditShardEvent[] {
  return approvals(p).filter((row) =>
    auditBlockField(row.block, "Stage") === slug && auditBlockField(row.block, "Unit") === null);
}

function recorded(row: AuditShardEvent) {
  const field = auditBlockField(row.block, REVIEW_FINDING_DISPOSITIONS_FIELD);
  if (field === null) return [];
  return (JSON.parse(field) as { dispositions: Array<{ artifact: string; id: string; status: string }> })
    .dispositions.map(({ artifact, id, status }) => ({ artifact, id, status }));
}

function alphaFinding(p: string) {
  return readReviewArtifactContexts(p, findStageBySlug("functional-design")!, "alpha")
    .flatMap((context) => context.findings)
    .map(({ id, status }) => ({ id, status }));
}

// The line a stage's gate says, for one point and for more, where no code is built after the Approve, each with its stage.
const ONE_OPEN = "The review left one point open: Functional Design R-01 (major: It is not covered). If you just approve, I'll move on with " +
  "it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with " +
  "it, or that it doesn't apply (and why).";
// What the brief says of the same Approve where no box carries that line.
const BRIEF_SENTENCE = "- **Approve** - move on with the open points still open. When you approve you can also type which ones " +
  "I should fix, which you're fine living with, and which don't apply (and why).";
const manyOpen = (points: string[]): string =>
  `The review left ${points.length} points open: ${points.slice(0, -1).join(", ")} and ${points.at(-1)}. If you just ` +
  "approve, I'll move on with them still open. Or type your approval and add which ones I should fix, which you're fine " +
  "living with, and which don't apply (and why).";

describe("t-unit-approval-dispositions: what the person reads before they approve a Unit", () => {
  // Code Review's one pass says READY and leaves a Minor point, as most do.
  test("a Minor point of Code Review is named before the question, and a plain Approve records it as Left open", () => {
    const p = fixture({ scope: "feature" });
    buildReviewed(p, "alpha", FEATURE_STAGES, { "code-review": { minor: "the handler" } });
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, asked } = askedFrom(p, "alpha", "sdk-ts");
    expect(asked.change_notices).toEqual([
      ONE_OPEN.replace("Functional Design R-01 (major: It is not covered)", "Code Review R-01 (The name says too little)"),
    ]);
    human(p, "Approve", session);
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"]).approved).toBe(true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "code-review", "alpha"), id: "R-01", status: "Left open",
    }]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Each stage's review numbers from R-01, so from four points on too each has
  // its stage and what it says.
  test("the points of several stages are named each with its stage, and from four on each with what it says", () => {
    const p = fixture();
    buildUnit(p, "alpha", STAGES, { "nfr-requirements": "latency", "nfr-design": "retries", "infrastructure-design": "the queue" });
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    // A Unit reported on its own here opens no gate, so the line comes with the question alone.
    const reported = tool(p, "orchestrate", [
      "report", "--stage", "code-generation", "--unit", "alpha", "--result", "awaiting-approval",
    ]);
    expect(reported.out).toContain("A Unit is not reported on its own in this work");
    expect(reported.out).not.toContain("The review left");
    const { session, env, asked } = askedFrom(p, "alpha", "sdk-ts");
    expect(asked.change_notices).toEqual([manyOpen(
      ["Functional Design", "NFR Requirements", "NFR Design", "Infrastructure Design"]
        .map((stage) => `${stage} R-01 (major: It is not covered)`),
    )]);
    // The agent says it, so nothing is kept for a hook or a later step to say it again.
    expect(existsSync(pendingPersonLinesPath(p, session))).toBe(false);
    expect(shownAfterShell(p, session, { ...env, CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("");
    human(p, "Approve, I'm fine with the ones on NFR and the queue", session);
    expect(checkpointed(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve",
      ...["nfr-requirements", "nfr-design", "infrastructure-design"]
        .flatMap((slug) => ["--accept-finding", `${stageArtifact(p, slug, "alpha")}#R-01`]),
    ]).approved).toBe(true);
    expect(unitApprovals(p, "alpha").flatMap(recorded).map(({ status }) => status)).toEqual([
      "Left open", "Accepted risk", "Accepted risk", "Accepted risk",
    ]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("with no point open the question comes with nothing more", () => {
    const p = fixture();
    buildReviewed(p, "alpha", STAGES, {});
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env, asked } = askedFrom(p, "alpha", "sdk-ts");
    expect(asked.question_id).toEqual(expect.any(String));
    expect(asked).not.toHaveProperty("change_notices");
    expect(askedFrom(p, "alpha", "cli").asked).not.toHaveProperty("change_notices");
    expect(shownAfterShell(p, session, { ...env, CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A line under the call of `ask` was a page away by the time the box opened: the agent shows its report first.
  test("in Claude Code's terminal the box shows the line under the question each time it is asked, and the brief leaves it to the box", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli" };
    delete env.AIDLC_UNATTENDED;
    const silent = (): void => expect(briefShown(p, env)).not.toContain("**Decision options:**");
    silent();
    const { session, asked } = askedFrom(p, "alpha", "cli");
    expect(asked.question_id).toEqual(expect.any(String));
    expect(asked).not.toHaveProperty("change_notices");
    expect(shownAfterShell(p, session, env)).toBe("");
    silent();
    const inBox = { ...boxOf(), question: `${UNIT_QUESTION}\n\n${ONE_OPEN}` };
    expect(shownBox(p, session, env)).toEqual(inBox);
    // Closed with Esc, and answered with words that decide nothing: the same question comes back with it.
    expect(shownBox(p, session, env)).toEqual(inBox);
    answersBox(p, session, env, inBox, "what is rule 3?");
    silent();
    expect(shownBox(p, session, env)).toEqual(inBox);
    // The answered box went back to the agent as shown, so its next question may hold the line already.
    expect(shownBox(p, session, env, inBox)).toEqual(inBox);
    answersBox(p, session, env, inBox, "Approve");
    expect(turnEnds(p, session, env)).toBe("");
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"], env).approved).toBe(true);
    expect(unitQuestionsAsked(p)).toBe(1);
    expect(unitApprovals(p, "alpha").flatMap(recorded).map(({ id, status }) => `${id} ${status}`)).toEqual(["R-01 Left open"]);
    expect(turnEnds(p, session, env)).toBe("");
    // Approved, the Unit has no question to leave the sentence to: the brief is the same from everywhere.
    expect(briefShown(p, env)).toBe(briefShown(p, { ...env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("in Claude Code's terminal a question asked in plain text has the line at the turn's end, and nothing says it after the approval", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
    expect(turnEnds(p, session, env)).toBe("");
    // Asked twice with nothing shown between: one copy waits.
    askedFrom(p, "alpha", "cli");
    askedFrom(p, "alpha", "cli");
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN]);
    // The person answers before the turn ends, so neither a box nor the turn's end said it: it is not said after the approval.
    human(p, "approve, but fix R-01", session);
    expect(checkpointed(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve",
      "--fix-finding", `${stageArtifact(p, "functional-design", "alpha")}#R-01`,
    ], env).approved).toBe(true);
    expect(unitApprovals(p, "alpha").flatMap(recorded).map(({ id, status }) => `${id} ${status}`)).toEqual(["R-01 Fix requested"]);
    saysNothingMore(p, session, env);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The question moves to the chat it is answered in, and the first chat goes on with its copy of the line.
  test("in Claude Code's terminal a Unit approved from another chat: the chat that asked never says the line afterwards", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    const other = "t-dispositions-other-chat";
    human(p, "Approve", other);
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", other, "--user-input", "Approve"], env).approved).toBe(true);
    // They come back to the first chat, and what it kept for them follows into that turn.
    human(p, "what is next?", session);
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN]);
    saysNothingMore(p, session, env);
    expect(pendingPersonLines(p, session).lines).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Claude Code 2.1.358 shows a question of 2,000 characters whole and opens no box for one past about 2,000. The brief
  // left the line to this box, so the hook does not drop it: it turns the call away with the room the line leaves.
  test.each([
    { left: "one point", stages: STAGES, open: {} as Record<string, string>, line: ONE_OPEN, room: 1719 },
    { left: "six points", stages: FEATURE_STAGES, open: {
      "nfr-requirements": "latency", "nfr-design": "retries", "infrastructure-design": "the queue", "code-generation": "the loop", "code-review": "the handler",
    }, line: manyOpen(["Functional Design", "NFR Requirements", "NFR Design", "Infrastructure Design", "Code Generation", "Code Review"]
      .map((stage) => `${stage} R-01 (major: It is not covered)`)), room: 1496 },
  ])("in Claude Code's terminal, with $left open, a question that fills the box beside the line is shown, and one character more is turned away with that number", ({ stages, open, line, room }) => {
    const p = fixture(stages === STAGES ? {} : { scope: "feature" });
    buildUnit(p, "alpha", stages, open);
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    const fills = boxOf(questionOf(room));
    const shown = shownBox(p, session, env, fills);
    expect(shown).toEqual({ ...fills, question: `${fills.question}\n\n${line}` });
    expect(shown.question).toHaveLength(2000);
    expect(turnedAway(p, session, env, boxOf(questionOf(room + 1)))).toEqual({ said: tooLong(room) });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // No answer comes to a call that was turned away: the line reaches the person by what the agent does next.
  test.each(["asks again with a shorter question", "asks in plain text"])("in Claude Code's terminal a question too long for its box is turned away each time, and then the agent %s: the line once, and never after the approval", (then) => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    for (const length of [1900, 1800]) expect(turnedAway(p, session, env, boxOf(questionOf(length)))).toEqual({ said: tooLong(1719) });
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN]);
    if (then === "asks in plain text") {
      expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
      human(p, "Approve", session);
    } else {
      const inBox = { ...boxOf(), question: `${UNIT_QUESTION}\n\n${ONE_OPEN}` };
      expect(shownBox(p, session, env)).toEqual(inBox);
      answersBox(p, session, env, inBox, "Approve");
    }
    expect(turnEnds(p, session, env)).toBe("");
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"], env).approved).toBe(true);
    expect(unitApprovals(p, "alpha").flatMap(recorded).map(({ id, status }) => `${id} ${status}`)).toEqual(["R-01 Left open"]);
    saysNothingMore(p, session, env);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Nothing of the Stop hook stood on the screen of Claude Code 2.1.358 after such a stop, so the kept line goes out with the stop.
  const STOPPED = "AI-DLC stopped the agent: it tried the same AskUserQuestion call 5 times in a row, and AI-DLC refused it each time for the same reason. " +
    "Ask the agent why, or tell it what to do next.";
  const same = boxOf(questionOf(1800));
  const LANDED = "beta's work is in the shared line now.";
  test.each([
    { types: "approve", stopHook: false }, { types: "approve", stopHook: true }, { types: "why did it stop?", stopHook: false },
  ])("in Claude Code's terminal the same question, too long for its box, asked five times in a row stops the turn with the line on the open points (Stop hook run after it: $stopHook), and the person types: $types", ({ types, stopHook }) => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    // Another line this chat keeps for the reply waits as it did.
    expect(addPendingPersonLines(p, session, [LANDED], { forReply: true, tool: true })).toBe(true);
    const again = (times: number): void => { for (let call = 0; call < times; call += 1) expect(turnedAway(p, session, env, same)).toEqual({ said: tooLong(1719) }); };
    // Worded anew, it is another call, and the count starts over.
    again(4);
    expect(turnedAway(p, session, env, boxOf(questionOf(1801)))).toEqual({ said: tooLong(1719) });
    again(4);
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN, LANDED]);
    expect(turnedAway(p, session, env, same)).toEqual({ said: tooLong(1719), continue: false, stopReason: `${STOPPED}\n\n${ONE_OPEN}` });
    expect(pendingPersonLines(p, session).lines).toEqual([LANDED]);
    const other = JSON.stringify({ systemMessage: LANDED });
    // A host that runs the Stop hook after such a stop shows what else was kept, and this line no second time.
    if (stopHook) expect(turnEnds(p, session, env)).toBe(other);
    human(p, types, session);
    if (types !== "approve") {
      // The agent answers and the turn ends: said once is enough. The question asked again, shorter, shows it in its box, as ever.
      expect(turnEnds(p, session, env)).toBe(other);
      const inBox = { ...boxOf(), question: `${UNIT_QUESTION}\n\n${ONE_OPEN}` };
      expect(shownBox(p, session, env)).toEqual(inBox);
      answersBox(p, session, env, inBox, "Approve");
    }
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"], env).approved).toBe(true);
    expect(unitApprovals(p, "alpha").flatMap(recorded).map(({ id, status }) => `${id} ${status}`)).toEqual(["R-01 Left open"]);
    expect(turnEnds(p, session, env)).toBe(types === "approve" && !stopHook ? other : "");
    saysNothingMore(p, session, env);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("in Claude Code's terminal another call, refused five times in a row while that question is open, stops with the words it always had, and the line stays kept", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    const trail = relative(p, join(seededRecordDir(p), "audit", "more.md")).replaceAll("\\", "/");
    const refused = (): { stopReason?: string } => {
      const result = hookRuns(p, session, env, "guard-tool-call", {
        hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `echo x >> ${trail}` },
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(2);
      return JSON.parse(result.stdout);
    };
    for (let call = 0; call < 4; call += 1) expect(refused()).not.toHaveProperty("stopReason");
    expect(refused().stopReason).toBe(STOPPED.replace("AskUserQuestion", "Bash"));
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN]);
    expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Claude Code stops only the helper then, and the person may not see it.
  test("in Claude Code's terminal a helper's fifth of that question reads as any other stop, and the line stays kept", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    for (let call = 0; call < 4; call += 1) turnedAway(p, session, env, same, { agent_id: "helper-1" });
    expect(turnedAway(p, session, env, same, { agent_id: "helper-1" })).toEqual({ said: tooLong(1719), continue: false, stopReason: STOPPED });
    expect(pendingPersonLines(p, session).lines).toEqual([ONE_OPEN]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each(["was shown as an earlier turn ended", "cannot be read"])("in Claude Code's terminal the stop on that question reads as any other where the kept line %s", (then) => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    if (then === "cannot be read") {
      rmSync(pendingPersonLinesPath(p, session));
      mkdirSync(pendingPersonLinesPath(p, session));
    } else {
      expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
    }
    for (let call = 0; call < 4; call += 1) turnedAway(p, session, env, same);
    expect(turnedAway(p, session, env, same)).toEqual({ said: tooLong(1719), continue: false, stopReason: STOPPED });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("in Claude Code's terminal a long question goes out as written where the record of the work cannot be read", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    rmSync(seededStateFile(p));
    mkdirSync(seededStateFile(p));
    const long = boxOf(questionOf(1900));
    expect(shownBox(p, session, env, long)).toEqual(long);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The question holds the whole check command (1,024 characters at most), so a long one leaves a line of several
  // points no room beside it, however short the question the agent then writes.
  test("in Claude Code's terminal a check command too long for the box and the line: the line under the call, the box as written, the brief's own sentence", () => {
    const p = fixture({ scope: "feature" });
    buildUnit(p, "alpha", FEATURE_STAGES, {
      "nfr-requirements": "latency", "nfr-design": "retries", "infrastructure-design": "the queue", "code-generation": "the loop", "code-review": "the handler",
    });
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    recordCommand(p, 1024);
    const { session, env, asked } = askedFrom(p, "alpha", "cli");
    expect(asked).not.toHaveProperty("change_notices");
    const line = manyOpen(["Functional Design", "NFR Requirements", "NFR Design", "Infrastructure Design", "Code Generation", "Code Review"]
      .map((stage) => `${stage} R-01 (major: It is not covered)`));
    expect(shownAfterShell(p, session, env)).toBe(`${JSON.stringify({ systemMessage: line })}\n`);
    expect(shownBox(p, session, env)).toEqual(boxOf());
    expect(turnEnds(p, session, env)).toBe("");
    expect(briefShown(p, env, "code-review")).toContain(BRIEF_SENTENCE);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Asked by `ask`, by the box's hook and by the brief: a no leaves the line under the call and the brief its sentence.
  test("in Claude Code's terminal, where the record of the work cannot be read, the line is not left to the box", () => {
    const p = fixture();
    const entry = process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
    try {
      expect(unitLineGoesInBox(p, ONE_OPEN)).toBe(true);
      // A folder in the state file's place: no read of it succeeds.
      rmSync(seededStateFile(p));
      mkdirSync(seededStateFile(p));
      expect(unitLineGoesInBox(p, ONE_OPEN)).toBe(false);
    } finally {
      if (entry === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = entry;
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("in Claude Code's terminal another box while the Unit's question stands is as the agent wrote it, and so is a batch's question", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, env } = askedFrom(p, "alpha", "cli");
    for (const labels of [["Nothing to add", "Add a rule"], ["Approve", "Edit the plan", "Reject"]]) {
      const other = boxOf("Is there something to keep for next time?", labels);
      expect(shownBox(p, session, env, other)).toEqual(other);
    }
    // The answer's reader takes a choice in any case and with the recommended mark, so the box is filled for it too.
    // A choice more beside the two leaves it that Unit's question: the answer to any box is kept as its reply.
    for (const labels of [["Approve", "Request Changes"], ["Approve (Recommended)", "Request changes"], ["Approve", "Request Changes", "Show me the code first"]]) {
      expect(shownBox(p, session, env, boxOf(UNIT_QUESTION, labels)).question).toBe(`${UNIT_QUESTION}\n\n${ONE_OPEN}`);
    }
    expect(shownBox(p, session, { ...env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" })).toEqual(boxOf());
    // However long the question is: only that Unit's own box, in the terminal, is ever turned away.
    // Nor one that holds the line already, as an answered box comes back to the agent.
    const long = questionOf(1900);
    for (const [box, where] of [
      [boxOf(`${long}\n\n${ONE_OPEN}`), env],
      [boxOf(long, ["Nothing to add", "Add a rule"]), env], [boxOf(long), { ...env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }], [boxOf(long), { ...env, AIDLC_UNATTENDED: "1" }],
    ] as const) expect(shownBox(p, session, where, box)).toEqual(box);
    // Two questions in one box: as the agent wrote it, with no line, which the brief has left to the box.
    expect(hookPrints(p, session, env, "guard-tool-call", {
      hook_event_name: "PreToolUse", tool_name: "AskUserQuestion",
      tool_input: { questions: [boxOf(), boxOf("Is there something to keep for next time?", ["Nothing to add", "Add a rule"])] },
    })).toBe("");
    expect(hookPrints(p, session, env, "guard-tool-call", {
      hook_event_name: "PreToolUse", tool_name: "AskUserQuestion",
      tool_input: { questions: [boxOf(long), boxOf("Is there something to keep for next time?", ["Nothing to add", "Add a rule"])] },
    })).toBe("");
    mintProtectedQuestion(p, {
      kind: "checkpoint-approval", session, target: { kind: "batch", batch: 1, units: ["alpha", "beta"] }, choices: ["Approve", "Request Changes"],
    });
    const batch = boxOf("Verified with `bun check.cjs` (exit 0). Approve this completed batch?");
    expect(shownBox(p, session, env, batch)).toEqual(batch);
    expect(shownBox(p, session, env, boxOf(long))).toEqual(boxOf(long));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A line from an older question never waits beside the new one, nor after one with no point open.
  test.each([
    { left: "a new point", report: { fixed: true, minor: "rule 4" }, line: ONE_OPEN.replace("R-01 (major: It is not covered)", "R-02 (The name says too little)") },
    { left: "no point", report: { fixed: true }, line: null },
  ])("in Claude Code's terminal a Unit asked about again after a re-check that leaves $left has no line of the question before", ({ report, line }) => {
    const p = fixture({ policy: "strict" });
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    askedFrom(p, "alpha", "cli");
    editDocument(p, "functional-design", "alpha");
    expect(next(p).construction_checkpoint?.rereview?.stage).toBe("functional-design");
    reviewThroughLog(p, "functional-design", "alpha", 2, report);
    const { session, env } = askedFrom(p, "alpha", "cli");
    expect(pendingPersonLines(p, session).lines).toEqual(line === null ? [] : [line]);
    expect(shownBox(p, session, env).question).toBe(line === null ? UNIT_QUESTION : `${UNIT_QUESTION}\n\n${line}`);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("in Claude Code's terminal, where the line cannot be kept for the hook, the agent is handed it", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    // A folder in the file's place: neither read nor written.
    mkdirSync(pendingPersonLinesPath(p, "t-dispositions-alpha"), { recursive: true });
    const { session, env, asked } = askedFrom(p, "alpha", "cli");
    expect(session).toBe("t-dispositions-alpha");
    expect(asked.change_notices).toEqual([ONE_OPEN]);
    expect(shownAfterShell(p, session, env)).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The approval then decides the stages before it, as its row's Gate Stages say.
  test("with the Unit's last stage skipped for every Unit, the points of the others are still named", () => {
    const p = fixture({ scope: "feature" });
    buildReviewed(p, "alpha", STAGES, { "functional-design": { open: "rule 3" } });
    for (const unit of ["alpha", "beta"]) {
      const skipped = tool(p, "state", ["skip", "code-review", "--unit", unit, "--reason", "not needed for this Unit"]);
      expect(skipped.status, skipped.out).toBe(0);
    }
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const { session, asked } = askedFrom(p, "alpha", "sdk-ts");
    expect(asked.stages).toContain("code-review");
    expect(asked.change_notices).toEqual([ONE_OPEN]);
    human(p, "Approve", session);
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"]).approved).toBe(true);
    const row = unitApprovals(p, "alpha").at(-1)!;
    expect(auditBlockField(row.block, "Gate Stages")).toBe(STAGES.join(", "));
    expect(recorded(row).map(({ status }) => status)).toEqual(["Left open"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t-unit-approval-dispositions: a Unit's findings on its own approval", () => {
  // The person saw alpha's open finding at alpha's checkpoint and approved the
  // Unit without saying what to do with it: it stays open, decided by nobody.
  test("the person approves each Unit: its row records Left open, the stage's own row records none", () => {
    const p = fixture();
    for (const unit of ["alpha", "beta"]) {
      buildUnit(p, unit);
      expect(next(p).construction_checkpoint?.unit).toBe(unit);
      approveUnit(p, unit, false);
    }
    expect(next(p).stage).not.toBe("functional-design");
    const finding = { artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01" };
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{ ...finding, status: "Left open" }]]);
    expect(unitApprovals(p, "beta").map(recorded)).toEqual([[]]);
    const stageRows = stageApprovals(p, "functional-design");
    expect(stageRows).toHaveLength(1);
    expect(auditBlockField(stageRows[0].block, "User Input")).toBeNull();
    expect(recorded(stageRows[0])).toEqual([]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "New" }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Nobody saw it: Construction ran on its own. The finding stays open, so the
  // next review of alpha's Functional Design re-checks it.
  test("Construction approves each Unit on its own: its row records Approved autonomously and the finding stays open", () => {
    const p = fixture({ autonomous: true });
    for (const unit of ["alpha", "beta"]) {
      buildUnit(p, unit);
      expect(next(p).construction_checkpoint).toMatchObject({ unit, human_required: false });
      approveUnit(p, unit, true);
    }
    expect(next(p).stage).not.toBe("functional-design");
    const finding = { artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01" };
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{ ...finding, status: "Approved autonomously" }]]);
    for (const slug of STAGES) {
      expect(stageApprovals(p, slug).map(recorded), slug).toEqual([[]]);
    }
    expect(readAllAuditShards(p)).not.toContain("Accepted risk");
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "New" }]);
    const reviewer = renderFindingsContext(
      readReviewArtifactContexts(p, findStageBySlug("functional-design")!, "alpha"), "reviewer",
    );
    const recheck = reviewer.slice(
      reviewer.indexOf("**Open findings to re-check**"),
      reviewer.indexOf("**Decided findings (settled, read-only)**"),
    );
    expect(recheck).toContain("| R-01 | Major |");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The work changed after its review and nothing re-checked it: whoever
  // approved, the Unit's row says so (#2208 part 1), and the finding stays open.
  test("a Unit whose reviewed document changed after its review is recorded as Changed after review on its row", () => {
    const p = fixture({ autonomous: true });
    buildUnit(p, "alpha");
    editDocument(p, "functional-design", "alpha");
    expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", human_required: false });
    approveUnit(p, "alpha", true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Changed after review",
    }]]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "New" }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Under strict a change to alpha's approved work gets its one re-check. It
  // finds the finding nobody accepted still there: that verdict is the last
  // word on the re-check, nothing refuses, and Construction approves alpha
  // again on its own, the finding still open.
  test("Guard Policy strict: a re-check that finds the open finding again stops at nothing, and the Unit is approved again", () => {
    const p = fixture({ autonomous: true, policy: "strict" });
    buildUnit(p, "alpha");
    approveUnit(p, "alpha", true);
    editDocument(p, "functional-design", "alpha");
    const recheck = next(p);
    expect(recheck.construction_checkpoint?.rereview?.stage, JSON.stringify(recheck)).toBe("functional-design");
    expect(reviewThroughLog(p, "functional-design", "alpha", 2, { still: true }).recovery).toBe("stale-receipt");
    const asked = next(p);
    expect(asked.construction_checkpoint, JSON.stringify(asked)).toMatchObject({
      unit: "alpha", ready: true, human_required: false,
    });
    expect(asked.construction_checkpoint?.rereview).toBeFalsy();
    approveUnit(p, "alpha", true);
    const rows = unitApprovals(p, "alpha");
    expect(rows).toHaveLength(2);
    expect(recorded(rows[1])).toEqual([{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Approved autonomously",
    }]);
    expect(next(p)).toMatchObject({ stage: "functional-design", unit: "beta" });
    const record = readAllAuditShards(p);
    for (const refusal of ["REVIEW_RECOVERY_SPENT", "REVIEW_BUDGET_EXHAUSTED"]) expect(record).not.toContain(refusal);
    expect(readAuditShardEvents(p).filter((row) => row.event === "GATE_REJECTED")).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The person accepted alpha's open finding at its checkpoint. Under strict a
  // later change to alpha's work gets its one re-check and the person is asked
  // about alpha again: the finding they accepted shows as decided, as at a
  // stage's gate, and is not put to them again as an open concern.
  test("Guard Policy strict, the person: asked about a Unit again after its re-check, a finding they accepted is not asked again", () => {
    const p = fixture({ policy: "strict" });
    buildUnit(p, "alpha");
    approveUnit(p, "alpha", false, ["--accept-finding", "R-01"]);
    editDocument(p, "functional-design", "alpha");
    expect(next(p).construction_checkpoint?.rereview?.stage).toBe("functional-design");
    reviewThroughLog(p, "functional-design", "alpha", 2, { still: true });
    expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", ready: true, human_required: true });
    const brief = tool(p, "review-brief", ["review", "--stage", "functional-design", "--why", "stale", "--unit", "alpha"]);
    expect(brief.status, brief.out).toBe(0);
    expect(brief.stdout).toContain("**Review outcome:** No open findings remain.");
    expect(brief.stdout).toContain("| R-01 | Major | functional-spec.md > rule 3 | Accepted risk |");
    expect(brief.stdout).not.toContain("**Decision options:**");
    expect(askedFrom(p, "alpha", "sdk-ts").asked).not.toHaveProperty("change_notices");
    approveUnit(p, "alpha", false);
    expect(next(p)).toMatchObject({ stage: "functional-design", unit: "beta" });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Stage by stage, the stage's own approval covers every Unit: the person's
  // records Left open, and one nobody gave records Approved autonomously.
  test.each([
    { autonomous: false, status: "Left open" },
    { autonomous: true, status: "Approved autonomously" },
  ])("stage by stage, autonomous $autonomous: the stage's approval records $status", ({ autonomous, status }) => {
    const p = fixture({ iteration: "stage-major", autonomous });
    for (const unit of ["alpha", "beta"]) buildUnit(p, unit, ["functional-design"]);
    const gate = next(p);
    expect(gate.stage, JSON.stringify(gate)).toBe("functional-design");
    expect(gate.construction_policy?.human_completion_required ?? true).toBe(!autonomous);
    if (!autonomous) human(p, "Approve", "t-dispositions-stage");
    for (const result of ["awaiting-approval", "approved"]) {
      const reported = tool(p, "orchestrate", ["report", "--stage", "functional-design", "--result", result,
        ...(result === "approved" && !autonomous ? ["--user-input", "Approve"] : [])]);
      expect(reported.status, reported.out).toBe(0);
    }
    const rows = stageApprovals(p, "functional-design");
    expect(rows).toHaveLength(1);
    expect(recorded(rows[0])).toEqual([{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status,
    }]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "New" }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // "Approve, but make sure R-01 gets fixed": a fix asked for is no decision,
  // so R-01 stays open and the next review re-checks it.
  test("the person approves a Unit and asks a finding fixed: its row records Fix requested and the finding stays open", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, "Approve, but make sure R-01 gets fixed", session);
    expect(checkpointed(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve", "--fix-finding", "R-01",
    ]).approved).toBe(true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Fix requested",
    }]]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "New" }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // "Approve, I'm fine with R-01", or "R-01 does not apply": what the person said
  // about the point is recorded on the Unit's approval, as at a stage's gate.
  test.each([
    { flag: "--accept-finding", value: "R-01", said: "Approve, I'm fine with R-01 as it is", status: "Accepted risk" },
    {
      flag: "--reject-finding", value: "R-01=rule 3 is out of scope", said: "Approve, R-01 does not apply, rule 3 is out of scope",
      status: "Rejected: rule 3 is out of scope",
    },
  ])("the person approves a Unit with $flag: its row records $status", ({ flag, value, said, status }) => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, said, session);
    expect(checkpointed(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve", flag, value,
    ]).approved).toBe(true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status,
    }]]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Asked about alpha again after its re-check marked R-01 fixed, the person
  // approves and says it is not: the reopening is recorded on the approval.
  test("the person approves a Unit and says a point the reviewer marked fixed is not: its row records Reopened", () => {
    const p = fixture({ policy: "strict" });
    buildUnit(p, "alpha");
    approveUnit(p, "alpha", false);
    editDocument(p, "functional-design", "alpha");
    expect(next(p).construction_checkpoint?.rereview?.stage).toBe("functional-design");
    reviewThroughLog(p, "functional-design", "alpha", 2, { fixed: true });
    expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", ready: true, human_required: true });
    const session = askUnit(p, "alpha", false);
    human(p, "Approve, but R-01 isn't fixed, rule 3 still has no test", session);
    expect(checkpointed(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve",
      "--reopen-finding", "functional-spec#R-01=rule 3 still has no test",
    ]).approved).toBe(true);
    expect(recorded(unitApprovals(p, "alpha").at(-1)!)).toEqual([{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Reopened: rule 3 still has no test",
    }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // An agent may drop the line it is handed, so the brief says what a plain
  // Approve leaves open wherever no box shows it, before the question and after it.
  test("the brief at a Unit's checkpoint says what a plain Approve leaves open, but where the box shows the line, and the work changed after its review everywhere", () => {
    const p = fixture();
    buildUnit(p, "alpha", STAGES, { "nfr-requirements": "latency" });
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const from = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
      if (extra.AIDLC_UNATTENDED === undefined) delete env.AIDLC_UNATTENDED;
      return env;
    };
    const terminal = from({ CLAUDE_CODE_ENTRYPOINT: "cli" });
    const elsewhere = [from({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }), from({ CLAUDE_CODE_ENTRYPOINT: "cli", AIDLC_UNATTENDED: "1" })];
    for (const env of elsewhere) expect(briefShown(p, env)).toContain(BRIEF_SENTENCE);
    askUnit(p, "alpha", false);
    for (const env of elsewhere) {
      expect(briefShown(p, env)).toContain("| R-01 | Major |");
      expect(briefShown(p, env)).toContain(BRIEF_SENTENCE);
    }
    expect(briefShown(p, terminal)).toContain("| R-01 | Major |");
    expect(briefShown(p, terminal)).not.toContain("**Decision options:**");
    editDocument(p, "nfr-requirements", "alpha");
    // The line names the one point the Approve still leaves open.
    expect(askedFrom(p, "alpha", "sdk-ts").asked.change_notices).toEqual([ONE_OPEN]);
    expect(briefShown(p, elsewhere[0])).toContain("- **Approve** - move on with the work as it is now, including what was changed after the " +
      "review (the review has not seen those changes), and with the other points still open. When you approve you can also type which ones");
    expect(briefShown(p, terminal)).toContain("- **Approve** - continue with the work as changed after review.");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The agent named a finding the Unit does not have: the shared refusal
  // names the open ones before anything is recorded, and the corrected retry
  // takes the person's reply they already gave.
  test("a fix asked for a finding the Unit does not have is refused with no row, and the retry approves with no new question", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, "Approve, but make sure the rule 3 finding gets fixed", session);
    const approve = (finding: string) => checkpoint(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve", "--fix-finding", finding,
    ]);
    const refused = approve("R-99");
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain(
      "Cannot ask a fix for R-99: it is not a current review finding for this gate. " +
        `Current open findings: ${stageArtifact(p, "functional-design", "alpha")}#R-01.`,
    );
    expect(unitApprovals(p, "alpha")).toEqual([]);
    const retried = approve("functional-spec#R-01");
    expect(retried.status, retried.out).toBe(0);
    expect(JSON.parse(retried.stdout).approved).toBe(true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Fix requested",
    }]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // An approval has no revision feedback to leave, so the refusal of a
  // reopening for a point the reviewer did not mark fixed does not point at one.
  test("a reopening asked as the Unit is approved, for a point not marked fixed, is refused without pointing at a change request", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, "Approve, but R-01 isn't fixed, rule 3 still has no test", session);
    const refused = checkpoint(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve",
      "--reopen-finding", "functional-spec#R-01=rule 3 still has no test",
    ]);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain("only a Resolved (reviewer) finding can be reopened. Choose a resolved reviewer finding.");
    expect(refused.out).not.toContain("leave ordinary revision feedback");
    expect(unitApprovals(p, "alpha")).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A misspelled finding flag would otherwise be dropped and the point
  // recorded as left open, not what the person said.
  test("a misspelled finding flag is refused with no row, and the retry approves with no new question", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, "Approve, but make sure R-01 gets fixed", session);
    const approve = (flag: string) => checkpoint(p, "alpha", [
      "--action", "approve", "--session", session, "--user-input", "Approve", flag, "R-01",
    ]);
    const refused = approve("--fix-findng");
    expect(refused.status, refused.out).toBe(1);
    const refusal = JSON.parse(refused.out).error as string;
    expect(refusal).toStartWith('checkpoint does not accept "--fix-findng". It accepts --unit, ');
    expect(refusal).toContain("--fix-finding");
    expect(unitApprovals(p, "alpha")).toEqual([]);
    const retried = approve("--fix-finding");
    expect(retried.status, retried.out).toBe(0);
    expect(JSON.parse(retried.stdout).approved).toBe(true);
    expect(unitApprovals(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Fix requested",
    }]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Construction approving a Unit on its own refuses a fix asked for, which no person asked", () => {
    const p = fixture({ autonomous: true });
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", human_required: false });
    askUnit(p, "alpha", true);
    const refused = checkpoint(p, "alpha", ["--action", "approve", "--fix-finding", "R-01"]);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain("Cannot record --fix-finding: Construction is approving this gate on its own");
    expect(unitApprovals(p, "alpha")).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // No person decided anything when Construction approves on its own, so an
  // acceptance or a rejection is refused to the agent, as a fix asked for is.
  test.each(["--accept-finding R-01", "--reject-finding R-01=out of scope"])(
    "Construction approving a Unit on its own refuses %s, which no person decided",
    (named) => {
      const p = fixture({ autonomous: true });
      buildUnit(p, "alpha");
      expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", human_required: false });
      askUnit(p, "alpha", true);
      const [flag, value] = [named.slice(0, named.indexOf(" ")), named.slice(named.indexOf(" ") + 1)];
      const refused = checkpoint(p, "alpha", ["--action", "approve", flag, value]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toContain(
        `Cannot record ${flag}: Construction is approving this gate on its own, so no person decided this finding.`,
      );
      expect(unitApprovals(p, "alpha")).toEqual([]);
    },
    NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  );

  // "Request Changes: R-01 does not apply": the rejection is a decision, kept
  // on the Unit's row, so R-01 is not put to the person again.
  test("Request Changes that rejects a finding records Rejected with the person's reason on the Unit's row", () => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    const session = askUnit(p, "alpha", false);
    human(p, "Request Changes: R-01 does not apply, rule 3 is out of scope. Rename the handler.", session);
    checkpointed(p, "alpha", [
      "--action", "reject", "--session", session, "--user-input", "Request Changes",
      "--reason", "Rename the handler", "--reject-finding", "R-01=rule 3 is out of scope",
    ]);
    expect(unitRejections(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Rejected: rule 3 is out of scope",
    }]]);
    expect(alphaFinding(p)).toEqual([{ id: "R-01", status: "Rejected: rule 3 is out of scope" }]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Asked about alpha again after its re-check marked R-01 fixed, the person
  // says it is not: the reopening is recorded as at a stage's gate.
  test("Request Changes that reopens a finding the reviewer marked fixed records Reopened with the person's reason", () => {
    const p = fixture({ policy: "strict" });
    buildUnit(p, "alpha");
    approveUnit(p, "alpha", false);
    editDocument(p, "functional-design", "alpha");
    expect(next(p).construction_checkpoint?.rereview?.stage).toBe("functional-design");
    reviewThroughLog(p, "functional-design", "alpha", 2, { fixed: true });
    expect(next(p).construction_checkpoint).toMatchObject({ unit: "alpha", ready: true, human_required: true });
    const session = askUnit(p, "alpha", false);
    human(p, "Request Changes: R-01 isn't fixed, rule 3 still has no test", session);
    checkpointed(p, "alpha", [
      "--action", "reject", "--session", session, "--user-input", "Request Changes",
      "--reopen-finding", "functional-spec#R-01=rule 3 still has no test",
    ]);
    expect(unitRejections(p, "alpha").map(recorded)).toEqual([[{
      artifact: stageArtifact(p, "functional-design", "alpha"), id: "R-01", status: "Reopened: rule 3 still has no test",
    }]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

// The line on the open points reaches the person through a hook, so the agent
// hears of it with what they write next, as of any line a hook shows
// (t-shown-lines-told-to-the-agent); and of none that nobody saw.
describe("t-unit-approval-dispositions: in Claude Code's terminal the agent is told of the line the person saw", () => {
  const told = (line: string): string => `Before this message AI-DLC itself showed the person this line:\n${line}\n` +
    "Their message may answer it. This line was shown to the person already; act on it only where their message asks for that.";
  // What the message hook hands the agent with it.
  const handed = (p: string, session: string, env: NodeJS.ProcessEnv, payload: object): string => {
    const human: NodeJS.ProcessEnv = { ...env };
    delete human.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const printed = hookPrints(p, session, human, "record-human-turn", payload);
    return printed === "" ? "" : JSON.parse(printed).hookSpecificOutput?.additionalContext ?? "";
  };
  const types = (p: string, session: string, env: NodeJS.ProcessEnv, prompt: string): string =>
    handed(p, session, env, { hook_event_name: "UserPromptSubmit", prompt });
  const asked = (): { p: string; session: string; env: NodeJS.ProcessEnv } => {
    const p = fixture();
    buildUnit(p, "alpha");
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    return { p, ...askedFrom(p, "alpha", "cli") };
  };

  test("the box closed with Esc and words typed: told once, with those words", () => {
    const { p, session, env } = asked();
    expect(shownBox(p, session, env).question).toBe(`${UNIT_QUESTION}\n\n${ONE_OPEN}`);
    expect(types(p, session, env, "fix it")).toContain(told(ONE_OPEN));
    expect(types(p, session, env, "and rule 4 too")).not.toContain("The review left");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the box answered: not told, as the box comes back to the agent as shown", () => {
    const { p, session, env } = asked();
    const box = shownBox(p, session, env);
    expect(handed(p, session, env, {
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [box] },
      tool_response: { questions: [box], answers: { [box.question]: "Approve" } },
    })).not.toContain("The review left");
    expect(types(p, session, env, "what is next?")).not.toContain("The review left");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the box replaced by another hook and answered without the line: not told, as nobody saw it", () => {
    const { p, session, env } = asked();
    expect(shownBox(p, session, env).question).toBe(`${UNIT_QUESTION}\n\n${ONE_OPEN}`);
    const other = boxOf();
    expect(handed(p, session, env, {
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [other] },
      tool_response: { questions: [other], answers: { [other.question]: "what is rule 3?" } },
    })).not.toContain("The review left");
    expect(types(p, session, env, "and rule 4?")).not.toContain("The review left");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A folder in the record's place: neither read nor written.
  test("the record of the lines cannot be read: the box shows the line all the same", () => {
    const { p, session, env } = asked();
    rmSync(pendingPersonLinesPath(p, session));
    mkdirSync(pendingPersonLinesPath(p, session));
    expect(shownBox(p, session, env).question).toBe(`${UNIT_QUESTION}\n\n${ONE_OPEN}`);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the line too long for the box, shown under the call: told with the answer, as the box did not hold it", () => {
    const p = fixture({ scope: "feature" });
    buildUnit(p, "alpha", FEATURE_STAGES, {
      "nfr-requirements": "latency", "nfr-design": "retries", "infrastructure-design": "the queue", "code-generation": "the loop", "code-review": "the handler",
    });
    expect(next(p).construction_checkpoint?.unit).toBe("alpha");
    recordCommand(p, 1024);
    const { session, env } = askedFrom(p, "alpha", "cli");
    const line = (JSON.parse(shownAfterShell(p, session, env)) as { systemMessage: string }).systemMessage;
    expect(line).toStartWith("The review left 6 points open: ");
    const box = shownBox(p, session, env);
    expect(box).toEqual(boxOf());
    expect(handed(p, session, env, {
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [box] },
      tool_response: { questions: [box], answers: { [box.question]: "fix them" } },
    })).toContain(told(line));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the box turned away for its length: not told, as nobody saw it", () => {
    const { p, session, env } = asked();
    expect(turnedAway(p, session, env, boxOf(questionOf(1900)))).toEqual({ said: tooLong(1719) });
    expect(types(p, session, env, "why does it take so long?")).not.toContain("The review left");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the stop on the fifth such box shows the line: told with the words typed next", () => {
    const { p, session, env } = asked();
    for (let call = 0; call < 4; call += 1) turnedAway(p, session, env, boxOf(questionOf(1800)));
    expect(turnedAway(p, session, env, boxOf(questionOf(1800))).stopReason).toContain(ONE_OPEN);
    expect(types(p, session, env, "fix it")).toContain(told(ONE_OPEN));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the line as the turn ends, for a question asked in plain text: told with the words typed next", () => {
    const { p, session, env } = asked();
    expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
    expect(types(p, session, env, "fix it")).toContain(told(ONE_OPEN));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The record goes with its last line, so the box's line is marked where no file is left.
  test("the line shown as a turn ended, and in the box asked once more, closed with Esc: told each time", () => {
    const { p, session, env } = asked();
    expect(turnEnds(p, session, env)).toBe(JSON.stringify({ systemMessage: ONE_OPEN }));
    expect(types(p, session, env, "what is rule 3?")).toContain(told(ONE_OPEN));
    expect(existsSync(pendingPersonLinesPath(p, session))).toBe(false);
    expect(shownBox(p, session, env).question).toBe(`${UNIT_QUESTION}\n\n${ONE_OPEN}`);
    expect(types(p, session, env, "fix it")).toContain(told(ONE_OPEN));
    expect(existsSync(pendingPersonLinesPath(p, session))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The kept copy goes unsaid as the turn ends once the Unit is approved.
  test("a line taken off unsaid after the approval: not told, as nobody saw it", () => {
    const { p, session, env } = asked();
    expect(types(p, session, env, "Approve")).not.toContain("The review left");
    expect(checkpointed(p, "alpha", ["--action", "approve", "--session", session, "--user-input", "Approve"], env).approved).toBe(true);
    expect(turnEnds(p, session, env)).toBe("");
    expect(types(p, session, env, "what is next?")).not.toContain("The review left");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
