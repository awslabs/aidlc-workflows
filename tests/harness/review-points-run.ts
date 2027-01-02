// The set-up for the points a Unit's last review leaves open when Construction
// finishes the stage by itself (#4072): a seeded Construction workflow, driven
// through the real tools and hooks in chats of its own, and what each chat keeps
// for the person's reply. Used by t-autonomous-review-points-line.test.ts,
// t-review-points-at-pick-up.test.ts, t-review-points-changed-since.test.ts and
// t-shown-lines-told-to-the-agent.test.ts.

import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "./test-budget.ts";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, runOrchestrateNext, seedBoltDag, seededRecordDir, seededStateFile } from "./fixtures.ts";
import type { Place } from "./review-points-words.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { artifactFilename, auditBlockField, findStageBySlug, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { sessionRecordPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
// The stage's checks are not this file's subject (t-checks-before-review).
process.env.AIDLC_DISABLE_SENSORS = "1";

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
export const JUMP = join(AIDLC_SRC, "tools", "aidlc-jump.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
export const SLUG = "functional-design";
export const SECOND = "nfr-requirements";
export const FIRST = "platform-foundation";
export const OTHER = "orders-api";
const SEPARATOR = "\u2014";
export const STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];
export const SESSION = "01995000-7a11-7000-8000-000000004072";

export const HERE: Place = { stage: SLUG, unit: FIRST };
// --- The set-up -------------------------------------------------------------

type Autonomy = "autonomous" | "gated";
type Walk = "unit-major" | "stage-major without skeleton";

// The issue's workflow: classic, solo, checkpoints on, serial, in its first
// per-Unit stage; one Unit at a time, or stage by stage as a wave.
export function state(autonomy: Autonomy, walk: Walk): string {
  const stageMajor = walk !== "unit-major";
  return `# AI-DLC State Tracking

## Project Information
- **Project**: review points under Continue automatically
- **Project Type**: Greenfield
- **Scope**: classic
- **State Version**: 8

## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: ${stageMajor ? "stage-major" : "unit-major"}
- **Unit Ownership**: solo
- **Construction Checkpoints**: enabled
- **Construction Execution**: ${stageMajor ? "swarm" : "serial"}
- **Construction Autonomy Mode**: ${autonomy}

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
${STAGES.map((stage) => `- [${stage === SLUG ? "-" : " "}] ${stage} ${SEPARATOR} EXECUTE`).join("\n")}
- [ ] build-and-test ${SEPARATOR} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${SLUG}
- **Status**: Running
`;
}

// A chat of its own, so nothing of the machine the test runs on names one.
export function chatEnv(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SESSION_OVERRIDE: SESSION, AIDLC_SESSION_OVERRIDE_SOURCE: "payload", ...more };
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  if (more.CLAUDE_CODE_ENTRYPOINT === undefined) delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}
export const TERMINAL = { CLAUDE_CODE_ENTRYPOINT: "cli" };

export function run(tool: string, args: string[], proj: string, env = chatEnv()): { rc: number; out: string } {
  const r = spawnSync(BUN, [tool, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export function jsonOf(out: string): Record<string, unknown> {
  const line = out.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
  return line ? JSON.parse(line) as Record<string, unknown> : {};
}

export function next(proj: string, env = chatEnv()): Record<string, unknown> {
  const result = runOrchestrateNext(ORCHESTRATE, proj, [], { env });
  expect(result.directive, result.out).not.toBeNull();
  return result.directive ?? {};
}

export const notices = (step: Record<string, unknown>): string[] =>
  Array.isArray(step.change_notices) ? step.change_notices.map(String) : [];

// unit complete's artifact check is a subject here, so the suite-wide
// artifact-guard skip is cleared per spawn, as in t260.
export function unitVerb(proj: string, action: string, at: Place = HERE, extra: string[] = [], env = chatEnv()): { rc: number; out: string } {
  const own = { ...env };
  delete own.AIDLC_SKIP_ARTIFACT_GUARD;
  return run(STATE, ["unit", action, "--stage", at.stage, "--unit", at.unit, ...extra], proj, own);
}

export function writeUnitArtifacts(proj: string, at: Place = HERE): void {
  const dir = join(seededRecordDir(proj), "construction", at.unit, at.stage);
  mkdirSync(dir, { recursive: true });
  for (const name of findStageBySlug(at.stage)!.produces ?? []) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name}\n${at.unit} design\n`, "utf-8");
  }
}

type Row = readonly [severity: string, finding: string];
// How the Prior findings table of a later pass reports the earlier points.
type Prior = ReadonlyArray<readonly [id: string, now: "Fixed" | "Still applies"]>;

const findingsBody = (rows: readonly Row[], prior: Prior, artifact: string): string =>
  "**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n" +
  prior.map(([id, now]) => `| ${id} | ${now} |  |  |\n`).join("") +
  "\n**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n" +
  rows.map(([severity, finding]) => `| ${severity} | ${artifact} | ${finding} | Settle it. |\n`).join("");

// One review pass through the logger: the request, the reviewer's file, the
// verdict. `body` replaces the two findings tables; `asked` names the message
// the person asked for a pass past the budget in.
export function reviewPass(
  proj: string, iteration: number, verdict: "READY" | "NOT-READY", rows: readonly Row[],
  options: { at?: Place; prior?: Prior; body?: string; asked?: string } = {},
): void {
  const at = options.at ?? HERE;
  const stage = findStageBySlug(at.stage)!;
  const reviewer = stage.reviewer!;
  const args = ["review", "--stage", at.stage, "--reviewer", reviewer, "--unit", at.unit, "--iteration", String(iteration)];
  const requested = run(LOG, [...args, ...(options.asked ? ["--person-asked", "--message", options.asked] : [])], proj);
  expect(requested.rc, requested.out).toBe(0);
  const { reviewFile: file } = jsonOf(requested.out) as { reviewFile: string };
  mkdirSync(dirname(join(proj, file)), { recursive: true });
  writeFileSync(join(proj, file), `**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Iteration:** ${iteration}\n\n` +
    `### Findings\n\n${options.body ?? findingsBody(rows, options.prior ?? [], artifactFilename(stage.produces![0]))}`);
  const recorded = run(LOG, [...args, "--verdict", verdict], proj);
  expect(recorded.rc, recorded.out).toBe(0);
}

// The agent works on a document between two passes, as the issue's run did.
export function repair(proj: string, at: Place = HERE): void {
  const name = artifactFilename(findStageBySlug(at.stage)!.produces![0]);
  writeFileSync(join(seededRecordDir(proj), "construction", at.unit, at.stage, name), `# ${name}\n${at.unit} design, repaired\n`, "utf-8");
}

// Documents of a finished stage change: by the agent, whose write the shipped
// hook records, or `byHand`, in an editor, with nothing on record. Each file by
// its name; gives back the texts they had.
export function changes(at: Place, names: readonly string[], byHand = false): Map<string, string> {
  const before = new Map<string, string>();
  for (const name of names) {
    const path = join(seededRecordDir(proj), "construction", at.unit, at.stage, name);
    before.set(path, readFileSync(path, "utf-8"));
    writeFileSync(path, `${before.get(path)}\nThe log never holds a card number.\n`, "utf-8");
    if (!byHand) hook(proj, "write-audit-log", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: path }, tool_response: { filePath: path } });
  }
  return before;
}

export function hook(proj: string, name: string, payload: Record<string, unknown>, env = chatEnv()): string {
  const own: NodeJS.ProcessEnv = { ...env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
  delete own.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", name], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env: own,
    input: JSON.stringify({ session_id: env.AIDLC_SESSION_OVERRIDE ?? SESSION, cwd: proj, ...payload }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

// The person types `prompt`; the shipped human-turn hook keeps it. Returns the
// id of the message it kept.
export function humanTurn(proj: string, prompt: string, env = chatEnv()): string {
  hook(proj, "record-human-turn", { hook_event_name: "UserPromptSubmit", prompt }, env);
  const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const id = turn === undefined ? null : auditBlockField(turn.block, "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}

// What Claude Code's terminal shows after a shell call, and when the turn ends.
export const shellHook = (proj: string, more: NodeJS.ProcessEnv = TERMINAL): string => hook(proj, "rebuild-stage-graph", {
  hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status --short" },
  tool_response: { stdout: "", stderr: "", interrupted: false },
}, chatEnv(more));
export const stopHook = (proj: string, more: NodeJS.ProcessEnv = TERMINAL): string =>
  hook(proj, "continue-workflow", { hook_event_name: "Stop", stop_hook_active: true }, chatEnv(more));
export const shows = (line: string): string => JSON.stringify({ systemMessage: line });

// The lines the chat keeps for the person's reply.
export function kept(proj: string, chat = SESSION): string[] {
  const path = `${sessionRecordPath(proj, chat)}.person-lines`;
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, "utf-8")) as { lines: Array<{ line: string; reply?: true }> }).lines
    .filter((entry) => entry.reply === true).map((entry) => entry.line);
}

// When the chat's waiting line says the first of its stages was completed.
export function keptSince(proj: string): number {
  return (JSON.parse(readFileSync(`${sessionRecordPath(proj, SESSION)}.person-lines`, "utf-8")) as { lines: Array<{ at: number; reply?: true }> })
    .lines.find((entry) => entry.reply === true)!.at;
}
export const completedAt = (proj: string, at: Place): number => Date.parse(readAuditShardEvents(proj).filter((row) =>
  row.event === "UNIT_COMPLETED" && auditBlockField(row.block, "Stage") === at.stage && auditBlockField(row.block, "Unit") === at.unit).at(-1)!.timestamp);

// The question the agent logs before it asks it in its own words.
export function logged(proj: string, env = chatEnv()): Record<string, unknown> {
  const asked = run(LOG, ["decision", "--stage", SECOND, "--decision", "Which limit do you want?", "--options", "Ten,Twenty"], proj, env);
  expect(asked.rc, asked.out).toBe(0);
  return jsonOf(asked.out);
}

// The engine's times are to the second: what comes after counts from the next.
export const tick = () => Bun.sleepSync(1100);

// The project of the case that runs, made by project() and removed by drop().
export let proj = "";
export function drop(): void {
  if (proj) cleanupTestProject(proj);
  proj = "";
}

export function project(autonomy: Autonomy = "autonomous", walk: Walk = "unit-major", units: string[] = [FIRST, OTHER]): string {
  proj = createOrchestrationTestProject();
  writeFileSync(seededStateFile(proj), state(autonomy, walk), "utf-8");
  seedBoltDag(proj, units);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic" }, proj);
  return proj;
}

// A setting of this piece of work, as the config setter writes it.
export function setting(name: string, value: string): void {
  const path = seededStateFile(proj);
  writeFileSync(path, readFileSync(path, "utf-8").replace("- **Revision Count**: 0", `- **Revision Count**: 0\n- **${name}**: ${value}`), "utf-8");
}

// The Unit's turn on a stage: routed there, its files written.
export function atStage(at: Place = HERE): void {
  const step = next(proj);
  expect(step).toMatchObject({ kind: "run-stage", stage: at.stage, unit: at.unit });
  writeUnitArtifacts(proj, at);
}

// Two passes, both NOT-READY: the points of the first still apply at the second.
export function spendReviews(first: readonly Row[], second: readonly Row[], at: Place = HERE): void {
  reviewPass(proj, 1, "NOT-READY", first, { at });
  repair(proj, at);
  reviewPass(proj, 2, "NOT-READY", second, {
    at, prior: first.map((_, index) => [`R-0${index + 1}`, "Still applies"] as const),
  });
}

// A review asked for twice whose reviewer gave no result: the fallback the
// reviewer protocol records, no reviewer's verdict.
export function reviewUnfinished(iteration: number): void {
  const args = ["review", "--stage", SLUG, "--reviewer", findStageBySlug(SLUG)!.reviewer!, "--unit", FIRST, "--iteration", String(iteration)];
  for (const more of [[], ["--retry-pending"], ["--verdict", "NOT-READY"]]) {
    const step = run(LOG, [...args, ...more], proj);
    expect(step.rc, step.out).toBe(0);
  }
}

// The Unit's stage completes as `next` names it, and nothing stops the walk.
export function completes(at: Place = HERE, env = chatEnv()): Record<string, unknown> {
  const step = next(proj, env);
  expect(step.kind, JSON.stringify(step)).toBe("print");
  expect(String(step.message)).toContain("its completion is not recorded");
  expect(step.offers).toBeUndefined();
  expect(unitVerb(proj, "start", at, [], env).rc).toBe(0);
  const done = unitVerb(proj, "complete", at, [], env);
  expect(done.rc, done.out).toBe(0);
  return jsonOf(done.out);
}

export function movesOn(stage = SECOND, env = chatEnv()): Record<string, unknown> {
  const after = next(proj, env);
  expect(after, JSON.stringify(after).slice(0, 400)).toMatchObject({ kind: "run-stage", stage, unit: FIRST });
  return after;
}

export function status(env = chatEnv()): string {
  const shown = run(UTILITY, ["status"], proj, env);
  expect(shown.rc, shown.out).toBe(0);
  return shown.out;
}

export const MAJOR: Row = ["Major", "No limit is set on failed sign-ins."];
export const LOGGED: Row = ["Major", "Card numbers are written to the log."];
export const ANSWER: Row = ["Major", "No answer time is set for the payment call."];
export const CRITICAL: Row = ["Critical", "Refunds can exceed the payment."];
export const MINOR: Row = ["Minor", "A heading is misspelled."];
