// Work under way, as the engine's own commands leave it: a plan written, asked
// about, approved, built and reviewed, and two Units one after the other. For
// the files whose cases need a project in one of these states with some folder
// in it: t-recorded-before-still-counts (a folder that left the source with an
// update) and t-left-out-while-open (one the person leaves out). A `Release` is
// the engine a step is taken with, so an earlier one can write what today's reads.

import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as audit from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import * as lib from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import * as posture from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, FIXTURES_DIR, REPO_ROOT,
  runOrchestrateNext, seedAidlcMemory, seedBoltDag, seededRecordDir, seededStateFile,
} from "./fixtures.ts";
import { testGuardEnvironment } from "./runner-profile.ts";
import * as swarmFixture from "./swarm-checkpoint.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "./test-budget.ts";

/** One engine: its folder, and its own modules for what a fixture writes itself. */
export interface Release {
  src: string;
  lib: typeof lib;
  audit: typeof audit;
  posture: typeof posture;
  swarm: typeof swarmFixture;
}
export const NOW: Release = { src: AIDLC_SRC, lib, audit, posture, swarm: swarmFixture };

export const STAGE = "code-generation";
export const REVIEWER = "aidlc-architecture-reviewer-agent";
export const REGISTRY = ".aidlc-source-paths.json";

export function put(root: string, path: string, body: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
export function putAll(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, body] of Object.entries(files)) put(root, path, body);
}

const created: string[] = [];
/** After each case: the projects `workspace` made. */
export function cleanUpWorkspaces(): void {
  while (created.length) cleanupTestProject(created.pop());
}
/** A project with work under way in it, so what is recorded has a place. */
export function workspace(): string {
  const project = createTestProject();
  created.push(project);
  cpSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), seededStateFile(project));
  return project;
}
export function git(dir: string, ...args: string[]): void {
  const said = spawnSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.autocrlf=false", ...args], { encoding: "utf-8" });
  expect(said.status, said.stderr).toBe(0);
}
export function commitAll(dir: string): void {
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "one");
}

export type State = { fingerprint: string; listing: Map<string, string> };
export function source(project: string, release: Release = NOW): State {
  const state = release.lib.workspaceSourceState(project);
  if (state === null) throw new Error(`the source did not bind: ${JSON.stringify(release.lib.lastWorkspaceSourceFailure())}`);
  return state;
}

// ---- One stage, step by step ------------------------------------------------

export type Policy = "off" | "relaxed" | "strict";
export const POLICY: Readonly<Record<Policy, string>> = { off: "off (from scope poc)", relaxed: "relaxed (set by you)", strict: "strict (set by you)" };
export const POLICIES: Policy[] = ["off", "relaxed", "strict"];
export interface Said { code: number; text: string }

export function run(release: Release, project: string, tool: string, args: string[], input?: unknown, env: NodeJS.ProcessEnv = {}): Said {
  const result = spawnSync(process.execPath, [join(release.src, "tools", tool), ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: project,
    encoding: "utf-8",
    env: {
      ...testGuardEnvironment(process.env, "production"),
      AIDLC_UNATTENDED: "0",
      AIDLC_PROJECT_DIR: project,
      CLAUDE_PROJECT_DIR: project,
      // Not the subject: the checks of the made documents and the summary question.
      AIDLC_DISABLE_SENSORS: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      ...env,
    },
    ...(input === undefined ? {} : { input: JSON.stringify({ session_id: "01995000-7a11-7000-8000-000000000003", cwd: project, ...input }) }),
  });
  return { code: result.status ?? -1, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}
export function ok(said: Said): string {
  expect(said.code, said.text).toBe(0);
  return said.text;
}
export const next = (release: Release, project: string): string =>
  ok(run(release, project, "aidlc-orchestrate.ts", ["next", "--project-dir", project]));
export const says = (release: Release, project: string, prompt: string): string =>
  ok(run(release, project, "aidlc.ts", ["engine", "hook", "record-human-turn"], { hook_event_name: "UserPromptSubmit", prompt }));
export const approvesPlan = (release: Release, project: string): string => {
  says(release, project, "approve");
  return ok(run(release, project, "aidlc-log.ts", ["answer", "--stage", STAGE, "--checkpoint", "plan-approval", "--details", "Approve Plan", "--project-dir", project]));
};
export const review = (release: Release, project: string, ...verdict: string[]): Said =>
  run(release, project, "aidlc-log.ts", ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "1", ...verdict, "--project-dir", project]);
export const report = (project: string, ...args: string[]): string =>
  ok(run(NOW, project, "aidlc-orchestrate.ts", ["report", "--stage", STAGE, ...args, "--project-dir", project]));
export const begins = (release: Release, project: string): string =>
  ok(run(release, project, "aidlc-testing-posture.ts", ["begin", "--stage-level", "--project-dir", project]));
export const firstWrite = (project: string): string =>
  ok(run(NOW, project, "aidlc.ts", ["engine", "hook", "guard-tool-call"], {
    hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: join(project, "src/made.ts"), content: "export const made = 1;\n" },
  }));
export const events = (project: string): string[] => lib.readAuditShardEvents(project).map((row) => row.event);
export const personChanges = (project: string): void => put(project, "src/base.ts", "export const base = false;\n");

export interface Started {
  release: Release;
  /** What git leaves out, a line of .gitignore each. */
  ignores?: readonly string[];
  files: Readonly<Record<string, string>>;
  link?: (project: string) => void;
}
/** The plan of a Unit, or of the stage as a whole, with its test instructions, as the builder writes them. */
export function planFor(project: string, unit: string | null, release: Release = NOW): void {
  const dir = join(seededRecordDir(project), "construction", ...(unit === null ? [] : [unit]), STAGE);
  put(dir, "code-generation-plan.md",
    "# Code Generation Plan\n\n## Summary\n\n- Builds: one small file\n- Touches: `src/made.ts`\n\n## Steps\n\n- [ ] Step 1: write `src/made.ts`\n\n" +
    release.posture.renderTestingContract(release.posture.resolveTestingPosture(project)));
  put(dir, "unit-test-instructions.md", "# Unit Test Instructions\n\nRun `bun test src/made.test.ts`.\n");
}
/** Code Generation began with `files` in the project; its plan is written and not asked about yet. */
export function planned(policy: Policy, { release, ignores = [], files, link }: Started): string {
  const project = workspace();
  cpSync(join(REPO_ROOT, "dist", "claude", "aidlc"), join(project, "aidlc"), { recursive: true });
  const state = readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8")
    .replace("- **Scope**: feature", "- **Scope**: poc")
    .replace("- **Change Control**: strict (from scope feature)", `- **Guard Policy**: ${POLICY[policy]}\n- **Plan Approval**: on (set by you)`)
    .replace(/^- \[[ xSR?-]\] code-generation(\s+\S\s+)EXECUTE$/m, "- [-] code-generation$1EXECUTE")
    .replace(/^- \*\*Current Stage\*\*:.*$/m, `- **Current Stage**: ${STAGE}`);
  expect(state).toContain("- **Plan Approval**: on (set by you)");
  writeFileSync(seededStateFile(project), state);
  putAll(project, {
    "src/base.ts": "export const base = true;\n",
    ".gitignore": ["aidlc/", ...ignores, ""].join("\n"),
  });
  commitAll(project);
  putAll(project, files);
  link?.(project);
  planFor(project, null, release);
  const start = release.lib.writeBaselineSourceSnapshot(project, STAGE, source(project, release).listing);
  release.audit.appendAuditEntry("WORKFLOW_STARTED", { Scope: "poc", "Source Baseline": start }, project);
  release.audit.appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-developer-agent", "Source Baseline": start }, project);
  says(release, project, "go on");
  return project;
}
/** That project with the plan question on the screen. */
export function asked(policy: Policy, started: Started): string {
  const project = planned(policy, started);
  expect(next(started.release, project)).toContain("plan-approval");
  return project;
}
/** That project once the person approved the plan. */
export function approved(policy: Policy, started: Started): string {
  const project = asked(policy, started);
  approvesPlan(started.release, project);
  return project;
}
/** Built, its review asked for, and the reviewer has written it. */
export function built(policy: Policy, started: Started): string {
  const release = started.release;
  const project = approved(policy, started);
  next(release, project);
  begins(release, project);
  put(project, "src/made.ts", "export const made = 1;\n");
  const dir = join(seededRecordDir(project), "construction", STAGE);
  put(dir, "code-generation-plan.md", readFileSync(join(dir, "code-generation-plan.md"), "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
  put(dir, "code-summary.md", "# Code Summary\n\n- `src/made.ts` written.\n");
  put(dir, "traceability.json", "{}\n");
  const slot = /have it write (\S+\.review\.md):/.exec(ok(review(release, project)))?.[1] as string;
  put(project, slot, `## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
  return project;
}

// ---- Units built one after the other ---------------------------------------

export const UNIT_STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", STAGE];
// The state file's separator between a stage slug and its action.
export const SEPARATOR = "\u2014";

export function unitTool(release: Release, project: string, name: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const said = spawnSync(process.execPath, [join(release.src, "tools", `aidlc-${name}.ts`), ...args, "--project-dir", project],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
  return said.stdout;
}
export function unitHuman(release: Release, project: string, prompt: string, session: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_UNATTENDED;
  const said = spawnSync(process.execPath, [join(release.src, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: project, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
}

/** Two Units in the classic scope, each approved at its own checkpoint. */
export function twoUnits(release: Release, policy: Policy, reviews: "advisory" | "none"): string {
  const project = workspace();
  seedAidlcMemory(project);
  writeFileSync(seededStateFile(project), `# AI-DLC State Tracking
## Project Information
- **Project**: Units over an update
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: classic
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Review Override**: ${reviews}
- **Guard Policy**: ${policy === "off" ? "off (from scope classic)" : POLICY[policy]}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${UNIT_STAGES.map((stage, index) => `- [${index === 0 ? "-" : " "}] ${stage} ${SEPARATOR} EXECUTE`).join("\n")}
- [ ] build-and-test ${SEPARATOR} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`);
  seedBoltDag(project, ["alpha", "beta"]);
  putAll(project, { "src/alpha.ts": "export const alpha = 1;\n", "src/beta.ts": "export const beta = 1;\n" });
  release.audit.appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic" }, project);
  return project;
}

/** A Unit's outputs, its claim on `claims`, its reviews where the scope has them, and its completions; returns what was said. */
export function buildUnit(
  release: Release, project: string, unit: string, claims: readonly string[], reviewed: boolean, stages: readonly string[] = UNIT_STAGES,
): string {
  let said = "";
  for (const slug of stages) {
    const stage = release.lib.findStageBySlug(slug);
    if (!stage) throw new Error(`no stage ${slug}`);
    const output = join(seededRecordDir(project), "construction", unit, slug);
    for (const name of stage.produces ?? []) put(output, release.lib.artifactFilename(name), `# ${unit} ${name}\n`);
    if (stage.workspace_requires) {
      put(output, "source-manifest.json", JSON.stringify({ stage: slug, unit, version: 1, writes: claims.map((path) => ({ path })) }));
    }
    if (reviewed) {
      const args = ["review", "--stage", slug, "--reviewer", stage.reviewer as string, "--unit", unit, "--iteration", "1"];
      const asked = unitTool(release, project, "log", args, { ...process.env, AIDLC_DISABLE_SENSORS: "1" });
      said += asked;
      const request = JSON.parse(asked.trim().split(/\r?\n/).at(-1) as string) as { reviewFile: string };
      put(project, request.reviewFile, `**Verdict:** READY\n**Reviewer:** ${stage.reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
      unitTool(release, project, "log", [...args, "--verdict", "READY"]);
    }
    release.audit.appendAuditEntry("UNIT_COMPLETED", {
      Stage: slug, Unit: unit,
      "Run floor": release.lib.latestMainWorkflowStageRunFloorForProject(project, slug, true, unit),
      ...(reviewed ? {} : {
        Mode: "wave",
        "Artifact Fingerprint": release.lib.reviewArtifactFingerprint(project, stage, unit, { requireRequiredArtifacts: true }) as string,
      }),
    }, project);
  }
  return said;
}

export function recordUnitCheck(release: Release, project: string): void {
  if (readFileSync(seededStateFile(project), "utf-8").includes("- **Construction Verification Command**:")) return;
  const script = join(seededRecordDir(project), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); for(const unit of ['alpha','beta']) if(!fs.readFileSync('src/'+unit+'.ts','utf8').includes(unit))process.exit(1);");
  const quote = (value: string): string => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const session = "recorded-before-command";
  const identity = ["--stage", STAGE, "--checkpoint", "verification-command", "--command", command, "--session", session];
  const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
  unitTool(release, project, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"], env);
  unitHuman(release, project, "Approve", session);
  unitTool(release, project, "log", ["answer", ...identity, "--details", "Approve"], env);
  unitTool(release, project, "state", ["set-construction-verification-command", command], env);
}

export interface UnitCheckpoint { verified?: boolean; approved?: boolean; errors?: string[]; change_notices?: string[] }
export const unitCheckpoint = (release: Release, project: string, unit: string, ...args: string[]): UnitCheckpoint =>
  JSON.parse(unitTool(release, project, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", "--action", ...args])) as UnitCheckpoint;

/** The Unit checked, asked about and approved (by `answered`); returns the lines said about an earlier one. */
export function approveUnit(release: Release, project: string, unit: string, answered = release): string[] {
  recordUnitCheck(release, project);
  const verified = unitCheckpoint(release, project, unit, "verify");
  expect(verified.errors).toEqual([]);
  expect(verified.verified).toBe(true);
  const session = `recorded-before-${unit}`;
  unitCheckpoint(release, project, unit, "ask", "--session", session);
  unitHuman(answered, project, "Approve", session);
  expect(unitCheckpoint(answered, project, unit, "approve", "--session", session, "--user-input", "Approve").approved).toBe(true);
  return verified.change_notices ?? [];
}
export function nextUnitStep(project: string, observer: NodeJS.ProcessEnv = {}): unknown {
  const said = runOrchestrateNext(join(NOW.src, "tools", "aidlc-orchestrate.ts"), project, [], { env: { ...process.env, ...observer } });
  expect(said.directive, said.stderr).not.toBeNull();
  return said.directive;
}
