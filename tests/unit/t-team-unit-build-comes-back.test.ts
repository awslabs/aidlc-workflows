// covers: function:emitTeamUnitMajorRunStage, function:teamUnitMajorWalkStep, function:unitReviewStep, function:nextReviewStepFor, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report
//
// On team work a Unit's Code Generation is handed back as its build, not its
// gate, while the build still owes work: the reviewer asked for repairs, or the
// person's Request Changes reopened it and the revision is not built yet. The
// code can only change under the build step, so a gate there left the agent no
// way to make the repairs or the changes, and the person a question whose ways
// on led back to it. That holds also after the chat compacted and the build
// step was lost, and on GitHub Copilot, whose adapter keeps that lost step on
// record. A review waiting for its verdict, a final verdict, and a first build
// whose review was never asked still go to the gate as before.
//
// Where the gate still cannot go ahead (a revision's review left with no
// verdict, or its code changed after the review), the person is asked which way
// to go on, with the one choice "Start the stage over". Picked, its command
// redoes that Unit's Code Generation, plan included, as a checkout that claimed
// the Unit already does: before, the choice's command brought the same question
// back each time.
//
// Mechanism: a team project whose Unit walks Functional Design before Code
// Generation, as a feature scope does, so Current Stage stays on Functional
// Design; the packaged Claude tree (and once the Copilot tree through its
// adapter); the person's messages through the human-turn hook; the compaction
// through the PreCompact hook. The Unit's design is settled from stub
// documents, with the guard skips t324-team-unit-progress-gates uses for that,
// for that part only. From the code plan on every check is on but two. The
// summary question, which a person meets after a stage's questions, is off,
// because the stub design has no questions to sum up. The stage checks, whose
// findings a person reads at the gate, are off for the review requests only,
// because the stub records would fail them. Neither decides which step comes
// next.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  artifactFilename,
  auditBlockField,
  GUARD_RECOVERY_ASK_TYPE,
  readAuditShardEvents,
  readStateFile,
  stateDigest,
  writeActiveDirectiveMarker,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { copilotAdapter, copilotCommand, SHAPES } from "../harness/code-generation-states.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
const projects: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop());
});

const BUN = process.execPath;
const CHAT = "t-team-unit-build-chat";
// The session the Code Generation states harness speaks for through Copilot's adapter.
const COPILOT_CHAT = "copilot-recovery-jump";
const REVIEWER = "aidlc-architecture-reviewer-agent";
// The state file's own separator between a stage and its plan word.
const D = "\u2014";
const GUARD_SKIPS = [
  "AIDLC_SKIP_ARTIFACT_GUARD", "AIDLC_SKIP_HUMAN_PRESENCE_GUARD", "AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD",
  "AIDLC_SKIP_REVISION_BACKSTOP", "AIDLC_ALLOW_DIRECT_AUDIT_EVENTS", "AIDLC_DISABLE_SENSORS",
];

function chatEnv(chat: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SESSION_OVERRIDE: chat, AIDLC_UNATTENDED: "0" };
  for (const key of GUARD_SKIPS) delete env[key];
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  return { ...env, ...extra };
}

interface Project {
  proj: string;
  // The work's record folder in the project, and the Unit's source file in it.
  record: string;
  source: string;
  writes: Array<{ repo?: string; path: string }>;
  tools: string;
  chat: string;
  design: NodeJS.ProcessEnv;
  lead: NodeJS.ProcessEnv;
  reviews: NodeJS.ProcessEnv;
}

function envs(chat: string): Pick<Project, "design" | "lead" | "reviews"> {
  return {
    design: chatEnv(chat, {
      AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      AIDLC_DISABLE_SENSORS: "1",
    }),
    lead: chatEnv(chat, { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" }),
    reviews: chatEnv(chat, { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1", AIDLC_DISABLE_SENSORS: "1" }),
  };
}

function stateText(rhythm?: "unit-end"): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: team build
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Unit Ownership**: team
${rhythm ? `- **Unit Gate Rhythm**: ${rhythm}\n` : ""}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design ${D} EXECUTE
- [S] nfr-requirements ${D} SKIP
- [S] nfr-design ${D} SKIP
- [S] infrastructure-design ${D} SKIP
- [ ] code-generation ${D} EXECUTE
- [ ] build-and-test ${D} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-08-20T00:00:00Z
`;
}

function tool(p: Project, file: string, args: string[], env: NodeJS.ProcessEnv = p.lead) {
  const r = spawnSync(BUN, [join(p.tools, file), ...args, "--project-dir", p.proj], {
    cwd: p.proj, encoding: "utf-8", env: { ...env, CLAUDE_PROJECT_DIR: p.proj, AIDLC_PROJECT_DIR: p.proj },
  });
  const stdout = r.stdout ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: r.status ?? -1, out: `${stdout}${r.stderr ?? ""}`, json };
}

function claudeHook(p: Project, name: string, payload: Record<string, unknown>) {
  const r = spawnSync(BUN, [join(p.tools, "aidlc.ts"), "engine", "hook", name], {
    cwd: p.proj, encoding: "utf-8", input: JSON.stringify({ session_id: p.chat, cwd: p.proj, ...payload }),
    env: { ...p.lead, CLAUDE_PROJECT_DIR: p.proj, AIDLC_PROJECT_DIR: p.proj },
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function says(p: Project, prompt: string): void {
  if (p.chat === COPILOT_CHAT) {
    const said = copilotAdapter(p.proj, "record-human-turn", {
      hook_event_name: "UserPromptSubmit", prompt, timestamp: new Date().toISOString(),
    });
    expect(said.code, said.stderr).toBe(0);
    return;
  }
  const said = claudeHook(p, "record-human-turn", { hook_event_name: "UserPromptSubmit", prompt });
  expect(said.status, said.out).toBe(0);
}

function compacts(p: Project): void {
  if (p.chat === COPILOT_CHAT) {
    expect(copilotAdapter(p.proj, "validate-state", { hook_event_name: "PreCompact" }).code).toBe(0);
    return;
  }
  const compacted = claudeHook(p, "validate-state", { hook_event_name: "PreCompact" });
  expect(compacted.status, compacted.out).toBe(0);
}

// The agent's edit of the Unit's source file, through the tool's own hook.
function edit(p: Project): number {
  if (p.chat === COPILOT_CHAT) {
    const copilot = SHAPES.find((shape) => shape.name === "copilot");
    return (copilot!.call(p.proj, COPILOT_CHAT, { tool: "Edit", path: join(p.proj, p.source) }) as { code: number }).code;
  }
  return claudeHook(p, "guard-tool-call", {
    hook_event_name: "PreToolUse", tool_name: "Edit",
    tool_input: { file_path: join(p.proj, p.source), old_string: "s", new_string: "s" },
  }).status;
}

// An engine command of the Code Generation part: through Copilot's adapter on its tree, else directly.
function engine(p: Project, file: string, args: string[], env: NodeJS.ProcessEnv = p.lead) {
  if (p.chat !== COPILOT_CHAT) return tool(p, file, args, env);
  const command = withCopyLaunchOptions(`bun .aidlc/tools/${file} ${args.map((arg) => JSON.stringify(arg)).join(" ")}`, "copilot");
  // The terminal runs it with this command's settings; the chat is the adapter's own.
  const ran = copilotCommand(p.proj, command, { ...env, AIDLC_SESSION_OVERRIDE: undefined });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: ran.code, out: `${ran.stdout}${ran.stderr}`, json };
}

function step(p: Project, env: NodeJS.ProcessEnv = p.lead): Record<string, unknown> {
  if (p.chat === COPILOT_CHAT && env === p.lead) {
    let directive = engine(p, "aidlc-orchestrate.ts", ["next"]).json;
    for (let part = 0; directive.kind === "load-steering" && part < 50; part++) {
      // The receipt goes into a shell line: only a plain token is passed on.
      const receipt = String(directive.receipt);
      expect(receipt).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      directive = engine(p, "aidlc-orchestrate.ts", ["continue", receipt]).json;
    }
    return directive;
  }
  const result = runOrchestrateNext(join(p.tools, "aidlc-orchestrate.ts"), p.proj, [], {
    env: { ...env, CLAUDE_PROJECT_DIR: p.proj, AIDLC_PROJECT_DIR: p.proj },
  });
  expect(result.directive, String(result.out)).not.toBeNull();
  return result.directive as Record<string, unknown>;
}

function guardRecoveryAsked(p: Project): number {
  return readAuditShardEvents(p.proj).filter((row) =>
    row.event === "QUESTION_ASKED" && auditBlockField(row.block, "Question Type") === "guard-recovery").length;
}

function reviewText(reviewer: string, iteration: number, verdict: "READY" | "NOT-READY"): string {
  const finding = verdict === "NOT-READY"
    ? "| Major | src/slugify.ts | slugify returns its input unchanged | lower-case it |\n"
    : "";
  return `## Review\n\n**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Date:** 2026-01-01T00:00:00Z\n` +
    `**Iteration:** ${iteration}\n\n### Findings\n\n**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n\n` +
    `**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n${finding}\n` +
    `### Summary\n\n${verdict === "READY" ? "Ready." : "Not ready."}\n`;
}

function reviewArgs(stage: string, unit: string, iteration: number, reviewer: string): string[] {
  return ["review", "--stage", stage, "--reviewer", reviewer, "--unit", unit, "--iteration", String(iteration)];
}

// The review requested (or `asked`, a request already made) and its verdict
// recorded, as the reviewer's file says. A copied tree catches up the
// project's own shared files (AGENTS.md and the git files) on its first hook
// run, as an install does when it is set up; the verdict that meets that
// change asks for the review again, which is done once.
function review(
  p: Project, stage: string, unit: string, iteration: number, verdict: "READY" | "NOT-READY",
  reviewer = REVIEWER, env: NodeJS.ProcessEnv = p.reviews, viaEngine = true, asked?: ReturnType<typeof tool>,
): ReturnType<typeof tool> {
  const run = viaEngine ? engine : tool;
  let requested = asked ?? run(p, "aidlc-log.ts", reviewArgs(stage, unit, iteration, reviewer), env);
  for (let round = 0; ; round++) {
    expect(requested.status, requested.out).toBe(0);
    const reviewFile = String(requested.json.reviewFile ?? "");
    expect(reviewFile, requested.out).not.toBe("");
    mkdirSync(dirname(join(p.proj, reviewFile)), { recursive: true });
    writeFileSync(join(p.proj, reviewFile), reviewText(reviewer, iteration, verdict));
    const recorded = run(p, "aidlc-log.ts", [...reviewArgs(stage, unit, iteration, reviewer), "--verdict", verdict], env);
    if (recorded.status === 0) return recorded;
    expect(round === 0 && recorded.out.includes("workspace source changed after REVIEW_REQUESTED"), recorded.out).toBe(true);
    requested = run(p, "aidlc-log.ts", reviewArgs(stage, unit, iteration, reviewer), env);
  }
}

// The Unit's Functional Design settled from stub documents and approved, as
// t324 settles it; Current Stage stays on Functional Design.
function designSettled(p: Project, unit: string, rhythm?: "unit-end"): void {
  says(p, "/aidlc");
  const design = step(p, p.design);
  expect(design).toMatchObject({ kind: "run-stage", stage: "functional-design", unit });
  const started = tool(p, "aidlc-state.ts", ["unit", "start", "--stage", "functional-design", "--unit", unit], p.design);
  expect(started.status, started.out).toBe(0);
  const designDir = join(p.record, "construction", unit, "functional-design");
  mkdirSync(designDir, { recursive: true });
  for (const artifact of ["entities", "rules", "functional-spec", "frontend-components", "traceability"]) {
    writeFileSync(join(designDir, artifactFilename(artifact)), `# ${artifact} for ${unit}\n`);
  }
  const completed = tool(p, "aidlc-state.ts", ["unit", "complete", "--stage", "functional-design", "--unit", unit], p.design);
  expect(completed.status, completed.out).toBe(0);
  review(p, "functional-design", unit, 1, "READY", String(design.reviewer), p.design, false);
  if (rhythm !== "unit-end") {
    expect(tool(p, "aidlc-orchestrate.ts", ["report", "--stage", "functional-design", "--unit", unit, "--result", "awaiting-approval"], p.design).status).toBe(0);
    says(p, "approve");
    expect(tool(p, "aidlc-orchestrate.ts", ["report", "--stage", "functional-design", "--unit", unit, "--result", "approved", "--user-input", "Approve"], p.design).status).toBe(0);
  }
}

// Team work at its first Unit's Code Generation, the lead's own checkout.
function teamAtCodeGeneration(
  options: { rhythm?: "unit-end"; copilot?: boolean; policyOff?: boolean } = {},
): Project & { unit: string } {
  const proj = createTestProject();
  projects.push(proj);
  seedAidlcMemory(proj);
  const copilot = options.copilot === true;
  if (copilot) {
    const tree = join(REPO_ROOT, "dist", "copilot");
    cpSync(join(tree, ".aidlc"), join(proj, ".aidlc"), { recursive: true });
    cpSync(join(tree, "aidlc"), join(proj, "aidlc"), { recursive: true, force: false });
  }
  // The Guard Policy the feature scope ships, as a new piece of work records it.
  const state = stateText(options.rhythm);
  writeFileSync(seededStateFile(proj), options.policyOff
    ? state.replace("- **Revision Count**: 0\n", "- **Revision Count**: 0\n- **Guard Policy**: off (from scope feature)\n")
    : state);
  seedBoltDag(proj, ["orders", "refunds"]);
  // The Unit plan as Units Generation leaves it, beside the stage graph's copy:
  // a rebuild of that graph reads the plan from here.
  const units = join(seededRecordDir(proj), "inception", "units-generation");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "unit-of-work-dependency.md"),
    "# Unit dependencies\n\n```yaml\nunits:\n  - name: orders\n    depends_on: []\n  - name: refunds\n    depends_on: []\n```\n");
  const chat = copilot ? COPILOT_CHAT : CHAT;
  const p: Project = {
    proj, record: seededRecordDir(proj), source: "src/slugify.ts", writes: [{ path: "src/slugify.ts" }],
    tools: copilot ? join(proj, ".aidlc", "tools") : join(AIDLC_SRC, "tools"), chat, ...envs(chat),
  };
  designSettled(p, "orders", options.rhythm);
  return { ...p, unit: "orders" };
}

function stagePath(p: Project & { unit: string }): string {
  return join(p.record, "construction", p.unit, "code-generation");
}

// The plan the person is asked to approve, with the Testing Contract it is built under.
function plan(p: Project & { unit: string }, extra = ""): void {
  mkdirSync(stagePath(p), { recursive: true });
  writeFileSync(join(stagePath(p), "code-generation-plan.md"),
    `# Code Generation Plan\n\n## Summary\n\n- Builds: the Unit's slug helper\n- Touches: ${p.source}\n` +
    `- Tests: 3 unit tests\n\n## Steps\n\n- [ ] Step 1: write the helper\n${extra}\n` +
    renderTestingContract(resolveTestingPosture(p.proj)));
  writeFileSync(join(stagePath(p), "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun `bun test`.\n");
}

// The plan written, asked, and approved by the person; the build handed over.
function approvedBuild(p: Project & { unit: string }): void {
  const { unit } = p;
  expect(step(p)).toMatchObject({ kind: "run-stage", stage: "code-generation", unit, plan_approval: { status: "plan" } });
  plan(p);
  expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit });
  says(p, "approve");
  const answered = engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]);
  expect(answered.status, answered.out).toBe(0);
  expect(step(p)).toMatchObject({ kind: "run-stage", stage: "code-generation", unit, plan_approval: { status: "approved" } });
}

// What the build leaves: the source, the stage's records, the plan's steps ticked.
function built(p: Project & { unit: string }, source = "export const slugify = (s: string) => s;\n"): void {
  mkdirSync(dirname(join(p.proj, p.source)), { recursive: true });
  writeFileSync(join(p.proj, p.source), source);
  const records = stagePath(p);
  writeFileSync(join(records, "traceability.json"), "{}\n");
  writeFileSync(join(records, "code-summary.md"), "# Code summary\n\nslugify.\n");
  writeFileSync(join(records, "source-manifest.json"), `${JSON.stringify({
    stage: "code-generation", unit: p.unit, version: 1, writes: p.writes,
  }, null, 2)}\n`);
  const plan = join(records, "code-generation-plan.md");
  writeFileSync(plan, readFileSync(plan, "utf-8").replace(/- \[ \] Step/g, "- [x] Step"));
}

function receipt(p: Project & { unit: string }, verb: "start" | "complete"): void {
  const recorded = engine(p, "aidlc-state.ts", ["unit", verb, "--stage", "code-generation", "--unit", p.unit]);
  expect(recorded.status, recorded.out).toBe(0);
}

function report(p: Project & { unit: string }, args: string[]): Record<string, unknown> {
  const reported = engine(p, "aidlc-orchestrate.ts", ["report", "--stage", "code-generation", "--unit", p.unit, ...args]);
  expect(reported.status, reported.out).toBe(0);
  return reported.json;
}

// The repairs made in the source alone, then the next pass. The Unit's start
// and completion are recorded where the engine names them: a request refused
// for the Unit's start names it, and the verdict's note names the completion
// of a Unit that was started.
function repairsReviewed(p: Project & { unit: string }, iteration: number): void {
  writeFileSync(join(p.proj, p.source), "export const slugify = (s: string) => s.toLowerCase();\n");
  const asked = engine(p, "aidlc-log.ts", reviewArgs("code-generation", p.unit, iteration, REVIEWER), p.reviews);
  const refused = asked.status !== 0;
  if (refused) {
    expect(asked.out).toContain(`unit start --stage code-generation --unit ${p.unit}`);
    receipt(p, "start");
  }
  const recorded = review(p, "code-generation", p.unit, iteration, "READY", REVIEWER, p.reviews, true, refused ? undefined : asked);
  if (recorded.out.includes(`unit complete --stage code-generation --unit ${p.unit}`)) receipt(p, "complete");
}

const BUILD = { kind: "run-stage", stage: "code-generation" };

describe("a team Unit's approved build comes back for the reviewer's repairs", () => {
  test("after the chat compacts and the review asks for repairs, next hands back the approved build", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    compacts(p);
    review(p, "code-generation", p.unit, 1, "NOT-READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    expect(guardRecoveryAsked(p)).toBe(0);
    repairsReviewed(p, 2);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
  });

  test("with one approval at the end of each Unit, the repairs at its last stage come back the same way", () => {
    const p = teamAtCodeGeneration({ rhythm: "unit-end" });
    approvedBuild(p);
    built(p);
    compacts(p);
    review(p, "code-generation", p.unit, 1, "NOT-READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(guardRecoveryAsked(p)).toBe(0);
  });

  test("with the Unit's start and completion recorded before its review, the repairs come back the same way", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    receipt(p, "start");
    built(p);
    receipt(p, "complete");
    compacts(p);
    review(p, "code-generation", p.unit, 1, "NOT-READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(guardRecoveryAsked(p)).toBe(0);
  });

  test("on GitHub Copilot, whose adapter keeps the lost build step on record, the repair edit goes in after next", () => {
    const p = teamAtCodeGeneration({ copilot: true });
    approvedBuild(p);
    built(p);
    compacts(p);
    review(p, "code-generation", p.unit, 1, "NOT-READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    expect(guardRecoveryAsked(p)).toBe(0);
  });
});

describe("a team Unit's approved build comes back for the person's Request Changes", () => {
  test("the Request Changes at the Unit's gate is carried out, and the revision reaches the gate again", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: make the slug lower-case");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);

    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    expect(guardRecoveryAsked(p)).toBe(0);
    plan(p, "- [ ] Step 2: lower-case the slug\n");
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
    says(p, "approve");
    expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);

    built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
    repairsReviewed(p, 1);
    const revised = step(p);
    expect(String(revised.message ?? ""), JSON.stringify(revised)).toContain("--result revised");
    expect(String(report(p, ["--result", "revised"]).message ?? "")).not.toContain("not approved yet");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    expect(guardRecoveryAsked(p)).toBe(0);
  });

  test("a revision whose plan names a file it removes reaches the gate again once its review is READY", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: drop the old helper");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "drop the old helper"]);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    plan(p, "- [ ] Step 2: remove the old helper `src/legacy-slug.ts`\n");
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
    says(p, "approve");
    expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
    repairsReviewed(p, 1);
    const revised = step(p);
    expect(String(revised.message ?? ""), JSON.stringify(revised)).toContain("--result revised");
    expect(String(report(p, ["--result", "revised"]).message ?? "")).not.toContain("not approved yet");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
  });

  test("with reviews off, the revision the person approved is handed back before the gate comes again", () => {
    const p = teamAtCodeGeneration();
    // The person turned reviews off for this work once its design was settled.
    writeFileSync(seededStateFile(p.proj), readFileSync(seededStateFile(p.proj), "utf-8")
      .replace("- **Test Strategy**: Standard\n", "- **Test Strategy**: Standard\n- **Review Override**: none\n"));
    approvedBuild(p);
    built(p);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: make the slug lower-case");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    plan(p, "- [ ] Step 2: lower-case the slug\n");
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
    says(p, "approve");
    expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
    const revised = step(p);
    expect(String(revised.message ?? ""), JSON.stringify(revised)).toContain("--result revised");
    expect(String(report(p, ["--result", "revised"]).message ?? "")).not.toContain("not approved yet");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
  });

  // The feature scope's own Guard Policy (off): the person's approval carries
  // over their Request Changes once the plan is revised, so the revised plan is
  // not asked again; the revision then goes on to the gate as on strict.
  function revisedUnderScopePolicy(p: Project & { unit: string }, step2: string, reviewed = false): void {
    approvedBuild(p);
    built(p);
    if (reviewed) review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: make the slug lower-case");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    plan(p, step2);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
  }

  function reviewsOff(p: Project & { unit: string }): void {
    writeFileSync(seededStateFile(p.proj), readFileSync(seededStateFile(p.proj), "utf-8")
      .replace("- **Test Strategy**: Standard\n", "- **Test Strategy**: Standard\n- **Review Override**: none\n"));
  }

  function gateAgain(p: Project & { unit: string }): void {
    const revised = step(p);
    expect(String(revised.message ?? ""), JSON.stringify(revised)).toContain("--result revised");
    expect(String(report(p, ["--result", "revised"]).message ?? "")).not.toContain("not approved yet");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
  }

  test("on the feature scope's own Guard Policy, with reviews off, the built revision reaches the gate again", () => {
    const p = teamAtCodeGeneration({ policyOff: true });
    reviewsOff(p);
    revisedUnderScopePolicy(p, "- [ ] Step 2: lower-case the slug\n");
    gateAgain(p);
  });

  test("on the feature scope's own Guard Policy, with reviews on, the reviewed revision reaches the gate again", () => {
    const p = teamAtCodeGeneration({ policyOff: true });
    revisedUnderScopePolicy(p, "- [ ] Step 2: lower-case the slug\n", true);
    repairsReviewed(p, 1);
    gateAgain(p);
  });

  test("on the feature scope's own Guard Policy, with reviews off, a revision whose plan names a file it removes reaches the gate again", () => {
    const p = teamAtCodeGeneration({ policyOff: true });
    reviewsOff(p);
    revisedUnderScopePolicy(p, "- [ ] Step 2: remove the old helper `src/legacy-slug.ts`\n");
    gateAgain(p);
  });

  test("with the Unit's start and completion recorded, the Request Changes still hands back the plan to revise", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    receipt(p, "start");
    built(p);
    receipt(p, "complete");
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: make the slug lower-case");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    expect(guardRecoveryAsked(p)).toBe(0);
  });
});

describe("a team Unit's build that comes back carries the person's own answers", () => {
  test("their Redo on re-entry at the Unit's gate brings the build back with the Redo as its answer", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    says(p, "redo the code for orders");
    const resumed = engine(p, "aidlc-orchestrate.ts", ["report", "--result", "resumed", "--choice", "redo"]);
    expect(resumed.status, resumed.out).toBe(0);
    const reopen = ["reopen", "--target", "code-generation", "--stages", "code-generation", "--units", p.unit, "--via", "redo", "--scope", "feature"];
    expect(resumed.out).toContain(`aidlc-jump.ts ${reopen.join(" ")}`);
    const reopened = engine(p, "aidlc-jump.ts", reopen);
    expect(reopened.status, reopened.out).toBe(0);
    // The redo is plan included: the plan is approved again before the build.
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
    says(p, "approve");
    expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
    expect(step(p)).toMatchObject({
      ...BUILD, unit: p.unit, plan_approval: { status: "approved" }, artifact_reuse: { decision: "redo", unit: p.unit },
    });
  });
});

describe("a team Unit's gate is unchanged where its build owes nothing", () => {
  test("a review READY at its first pass opens the gate", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
  });

  test("a review waiting for its verdict gets the agent's own step to record it", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    const asked = engine(p, "aidlc-log.ts", reviewArgs("code-generation", p.unit, 1, REVIEWER), p.reviews);
    expect(asked.status, asked.out).toBe(0);
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit, agent_work: true });
    expect(guardRecoveryAsked(p)).toBe(0);
  });

  test("a built revision whose review waits for its verdict keeps its gate each time next comes", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    review(p, "code-generation", p.unit, 1, "READY");
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true, unit_gate: "per-stage" });
    report(p, ["--result", "awaiting-approval"]);
    says(p, "Request Changes: make the slug lower-case");
    report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
    plan(p, "- [ ] Step 2: lower-case the slug\n");
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
    says(p, "approve");
    expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
    expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
    expect(edit(p)).toBe(0);
    built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
    const asked = engine(p, "aidlc-log.ts", reviewArgs("code-generation", p.unit, 1, REVIEWER), p.reviews);
    expect(asked.status, asked.out).toBe(0);
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit, agent_work: true });
    // Once the question is the step on record, the revision still reads as built.
    for (let again = 0; again < 2; again++) {
      expect(step(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit });
    }
  });

  test("a first build whose review was never asked gets the agent's own step to ask for it", () => {
    const p = teamAtCodeGeneration();
    approvedBuild(p);
    built(p);
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit, agent_work: true });
    expect(guardRecoveryAsked(p)).toBe(0);
  });
});

const RESTART = "Start the stage over";
// The redo of the Unit's own Code Generation, plan included: the reopen the
// pick's command names, for that Unit and that stage only.
const REDO = [
  "reopen", "--target", "code-generation", "--stages", "code-generation", "--units", "orders", "--via", "redo",
  "--scope", "feature",
];

// The person's Request Changes at the Unit's gate, carried out: the revised
// plan approved in their words and built through the tool's own hook.
function revisionBuilt(p: Project & { unit: string }): void {
  approvedBuild(p);
  built(p);
  review(p, "code-generation", p.unit, 1, "READY");
  expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, gate_only: true });
  report(p, ["--result", "awaiting-approval"]);
  says(p, "Request Changes: make the slug lower-case");
  report(p, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "make the slug lower-case"]);
  expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "revise" } });
  plan(p, "- [ ] Step 2: lower-case the slug\n");
  expect(step(p)).toMatchObject({ kind: "ask", ask_type: "plan-approval", unit: p.unit });
  says(p, "approve");
  expect(engine(p, "aidlc-log.ts", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]).status).toBe(0);
  expect(step(p)).toMatchObject({ ...BUILD, unit: p.unit, plan_approval: { status: "approved" } });
  expect(edit(p)).toBe(0);
  built(p, "export const slugify = (s: string) => s.toLowerCase();\n");
}

// The question whose one choice starts the stage over, as the person meets it.
// Road A: the revision's review asked and its verdict not recorded, so the
// agent's own step to record it comes first. Road B: the revision reviewed
// READY and its code changed after the review.
function restartAsked(p: Project & { unit: string }, road: "A" | "B"): void {
  revisionBuilt(p);
  if (road === "A") {
    const asked = engine(p, "aidlc-log.ts", reviewArgs("code-generation", p.unit, 1, REVIEWER), p.reviews);
    expect(asked.status, asked.out).toBe(0);
    expect(step(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit, agent_work: true });
  } else {
    review(p, "code-generation", p.unit, 1, "READY");
    writeFileSync(join(p.proj, p.source), "export const slugify = (s: string) => s.trim().toLowerCase();\n");
  }
  const question = step(p);
  expect(question).toMatchObject({ kind: "ask", ask_type: "guard-recovery", stage: "code-generation", unit: p.unit });
  expect(question.agent_work).toBeUndefined();
  expect((question.choices as Array<{ label: string }>).map((choice) => choice.label)).toEqual([RESTART]);
}

// The person picks it: their reply through the human-turn hook, and the agent's
// record of the pick it read, as at any engine question.
function picksRestart(p: Project & { unit: string }, unit?: string): void {
  says(p, RESTART);
  const picked = engine(p, "aidlc-log.ts", [
    "answer", "--stage", "code-generation", ...(unit ? ["--unit", unit] : []), "--checkpoint", "guard-recovery",
    "--details", RESTART,
  ]);
  expect(picked.status, picked.out).toBe(0);
}

// The pick's own command, `next --stage code-generation`, and the reopen its print names, if it names one. On
// GitHub Copilot's tree it runs through the adapter as the agent types it, so the adapter reads it as that command.
function restartStep(p: Project & { unit: string }): { directive: Record<string, unknown>; command?: string } {
  let directive: Record<string, unknown> = {};
  if (p.chat === COPILOT_CHAT) {
    const ran = copilotCommand(p.proj, withCopyLaunchOptions("bun .aidlc/tools/aidlc-orchestrate.ts next --stage code-generation", "copilot"),
      { ...p.lead, AIDLC_SESSION_OVERRIDE: undefined });
    try {
      directive = JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
    } catch {
      directive = {};
    }
  } else {
    directive = (runOrchestrateNext(join(p.tools, "aidlc-orchestrate.ts"), p.proj, ["--stage", "code-generation"], {
      env: { ...p.lead, CLAUDE_PROJECT_DIR: p.proj, AIDLC_PROJECT_DIR: p.proj },
    }).directive ?? {}) as Record<string, unknown>;
  }
  const command = /`([^`]* reopen --target code-generation [^`]*)`/.exec(String(directive.message ?? ""))?.[1];
  return { directive, ...(command ? { command } : {}) };
}

// The reopen run as the agent runs it, through the tool's own hook before it:
// its refusal (2), or 0 once it ran. On Claude Code's tree the hook reads the
// engine's installed spelling.
function runsReopen(p: Project & { unit: string }, command: string): number {
  if (p.chat === COPILOT_CHAT) {
    // The terminal runs it through a shell: the tree's own launch, written here,
    // and after it only plain words read from the engine's message, nothing a
    // shell reads as more than words.
    const launch = withCopyLaunchOptions("bun .aidlc/tools/aidlc-jump.ts", "copilot");
    expect(command).toStartWith(`${launch} `);
    const words = command.slice(launch.length);
    expect(words).toMatch(/^[A-Za-z0-9 ._/=:-]+$/);
    const ran = copilotCommand(p.proj, `${launch}${words}`, { ...p.lead, AIDLC_SESSION_OVERRIDE: undefined });
    if (ran.refused !== null) return 2;
    expect(ran.code, `${ran.stdout}${ran.stderr}`).toBe(0);
    return 0;
  }
  const installed = command.replace(/^bun (?:"?--config=\S*aidlc-bunfig\.toml"? --no-env-file )?\S*aidlc-jump\.ts /, "aidlc engine jump ");
  const guarded = claudeHook(p, "guard-tool-call", {
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: installed },
  });
  if (guarded.status !== 0) return guarded.status;
  const ran = tool(p, "aidlc-jump.ts", installed.slice("aidlc engine jump ".length).split(" "));
  expect(ran.status, ran.out).toBe(0);
  return 0;
}

// After the pick: the Unit's redo printed with the line the person reads, the
// reopen admitted and run, and the plan put to the person again; a second
// `next --stage code-generation` redoes nothing more, and the Unit's
// Functional Design stays as the person approved it.
function restartRedoesTheUnit(p: Project & { unit: string }): void {
  const restarted = restartStep(p);
  expect(restarted.command, String(restarted.directive.message)).toBeDefined();
  expect(restarted.command).toEndWith(REDO.join(" "));
  expect(String(restarted.directive.message)).toContain(
    "Redoing Code Generation for unit orders from the start, plan included. Its plan comes back to you for approval.",
  );
  expect(runsReopen(p, restarted.command!)).toBe(0);
  expect(step(p)).toMatchObject({
    kind: "ask", ask_type: "plan-approval", unit: p.unit, question: "Approve the code plan for orders?",
  });
  expect(restartStep(p).command).toBeUndefined();
  expect(existsSync(join(p.record, "construction", p.unit, "functional-design", artifactFilename("entities")))).toBe(true);
}

describe("a team Unit's restart the person picks at its gate redoes that Unit's build", () => {
  test("with the revision's review left with no verdict, their pick redoes the Unit's Code Generation, plan included", () => {
    const p = teamAtCodeGeneration();
    restartAsked(p, "A");
    picksRestart(p);
    restartRedoesTheUnit(p);
  });

  test("with the revision's code changed after its review, their pick redoes the Unit's Code Generation, plan included", () => {
    const p = teamAtCodeGeneration();
    restartAsked(p, "B");
    picksRestart(p);
    restartRedoesTheUnit(p);
  });

  test("on GitHub Copilot, through its adapter, their pick redoes the Unit's Code Generation the same way", () => {
    const p = teamAtCodeGeneration({ copilot: true });
    restartAsked(p, "B");
    picksRestart(p);
    restartRedoesTheUnit(p);
  });

  // Before the pick, the stage named by name carries on where the walk is, and
  // the Unit's reopen is not let through.
  test("before the person picks, the restart's command asks again and the Unit's reopen is refused", () => {
    const p = teamAtCodeGeneration();
    restartAsked(p, "B");
    const named = restartStep(p);
    expect(named.command).toBeUndefined();
    expect(named.directive).toMatchObject({ kind: "ask", ask_type: "guard-recovery", unit: p.unit });
    expect(runsReopen(p, `aidlc engine jump ${REDO.join(" ")}`)).toBe(2);
  });

  // A pick recorded for another Unit than the one the walk is on: the
  // restart's command prints no reopen and asks about the walk's own Unit
  // again, and with that question on record the other Unit's reopen is not
  // let through either.
  test("a pick recorded for another Unit redoes neither Unit", () => {
    const p = teamAtCodeGeneration();
    restartAsked(p, "B");
    writeActiveDirectiveMarker(p.proj, {
      kind: "ask",
      ask_type: GUARD_RECOVERY_ASK_TYPE,
      stage: "code-generation",
      unit: "refunds",
      state_sha256: stateDigest(readStateFile(p.proj)),
      remedies: [{
        op: "redo-jump",
        label: RESTART,
        action: "Restart the stage from the top with /aidlc --stage code-generation.",
        interaction: "command",
        operation: { kind: "restart-stage", stage: "code-generation" },
      }],
    });
    picksRestart(p, "refunds");
    expect(restartStep(p).command).toBeUndefined();
    const refunds = REDO.map((word) => word === "orders" ? "refunds" : word);
    expect(runsReopen(p, `aidlc engine jump ${refunds.join(" ")}`)).toBe(2);
  });
});
