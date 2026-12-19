// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-state:set-unit-ownership, audit:UNIT_OWNERSHIP_SET, audit:CONSTRUCTION_POLICY_SET, function:teamsAcrossReposLine, function:buildOutBlockedLine, function:whoBuildsNote, function:unitsToStaff
//
// Who builds the Units is asked once, by the engine, as Inception ends (#1395).
// A plan of two or more Units reached Construction with nobody asked: the
// question was one paragraph of Delivery Planning prose keyed to a step that
// no longer runs, and a workflow without Delivery Planning never carried it.
// Here the first step into a per-Unit Construction stage, while nothing is
// built, asks "Just me" or "Several teams or people" once; a pick records the answer
// (a resume, a second chat and a clone read it), a turn with no pick leaves
// this session building with one line saying how to change it, and work that
// spans several repos gets one true line instead of a choice that would be
// refused: a workspace not in git, or a project in a folder of a bigger
// repository, which says where it sits. One Unit, or no Unit plan, is never
// asked. A person who says who builds the Units before the question comes
// (in Delivery Planning, say) is recorded from their own message by the
// setter their Inception step hands the agent, and is not asked it after.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { readAuditShardEvents, unitParticipantPath } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const STAGE_FILE = join(import.meta.dir, "..", "..", "core", "aidlc-common", "stages", "inception", "delivery-planning.md");

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  AIDLC_SKIP_ARTIFACT_GUARD: "1",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
};
delete ENV.AWS_AIDLC_DEFAULT_SCOPE;
const chat = (session: string): NodeJS.ProcessEnv => ({
  ...ENV,
  AIDLC_SESSION_OVERRIDE: session,
  AIDLC_SESSION_OVERRIDE_SOURCE: "payload",
});
const CHAT = chat("01995000-7a11-7000-8000-000000001395");

const QUESTION = "Inception is done, and the plan has 2 Units. Who builds them?";
const DEFAULT_LINE = "This session builds the 2 Units one after another. To leave them open for a person or a team to take " +
  "instead, say so at any time.";
const APPROVALS_LINE = "Whoever builds a Unit will approve it after every stage. Do you want them to approve once at the " +
  "end of each Unit instead? I'd keep after every stage, so a wrong turn is caught at the stage where it happens.";
const REPOS_LINE = "This work spans 2 repos and this workspace is not a git repository, so this session builds " +
  "its 2 Units: to leave them open for a person or a team to take, put the workspace in git first.";
// How a team takes a Unit, said while none has (#3363), in a project with no
// remote to share the work with: a team's own clone offers it the Units.
const HANDOUT_LINE = "Nobody has taken a Unit yet, so this session builds them here, starting with the alpha " +
  "Unit. To leave the Units open for a person or a team to take instead, share this work through git; whoever takes " +
  "one then runs `/aidlc` in their own clone.";
const SKELETON_HANDOUT_LINE = "Nobody has taken a Unit yet, so this session builds them here, starting with the " +
  "alpha Unit, the walking skeleton the others build on. To leave the others open for a person or a team to take, " +
  "share this work through git once it is built and approved; whoever takes one then runs `/aidlc` in their own clone.";
// The note a step carries for the agent while the person can still say who
// builds the Units, word for word: before the question an unclear answer waits
// for it; after a pick in Inception, or the question passed over, it stays.
const SETTER = withCopyLaunchOptions("bun .claude/tools/aidlc-state.ts set-unit-ownership");
const SETTERS = `run \`${SETTER} solo --message <id>\` when this session builds them all, or \`${SETTER} team --message <id>\` ` +
  "when other people take some or all of them, whether or not the person builds one too (it leaves every Unit open to " +
  "take), with the id of the message they said it in, and tell them in one plain line of its " +
  "own what it recorded, with the notice line it prints, if any.";
const WHO_BUILDS_NOTE = "When the person has said who builds the Units before AI-DLC asks it, record it from their " +
  `message, and where it is not clear which, leave it for AI-DLC's own question: ${SETTERS}`;
const WHO_BUILDS_CHANGE_NOTE = "When the person says who builds the Units, record it from their message, and where it is " +
  `not clear which, leave the record as it is: ${SETTERS}`;
// The commands for how the Units are approved go out only with what asks about
// it: beside the offer line, and on the question whose second choice invites
// the answer with the pick. Recording teams hands none.
const RHYTHM = withCopyLaunchOptions("bun .claude/tools/aidlc-state.ts set-unit-gate-rhythm");
// Once at the end is fewer approvals, so each command names the message the person asked in.
const RHYTHM_NOTE = `When the person asks for one approval at the end of each Unit, run \`${RHYTHM} unit-end --message <id>\` ` +
  "with the id of the message they asked in (`per-stage` when they ask to keep approvals after every stage); then tell " +
  "them in plain words what it reports.";
const STAFFING_RHYTHM_NOTE = "When the person picks Several teams or people and asks in the same reply for one approval " +
  `at the end of each Unit, run \`${RHYTHM} unit-end --message <id>\` with the id of that reply after that choice's ` +
  "command, and tell them in plain words what it reports.";
// The command as handed, its message left out: these cases run with the presence check off.
const unitEndCommand = (note: unknown): string[] => {
  const m = /`[^`]*aidlc-state\.ts (set-unit-gate-rhythm unit-end) --message <id>`/.exec(String(note ?? ""));
  expect(m, String(note)).not.toBeNull();
  return m![1].split(" ");
};
const saysHandout = (d: Directive) =>
  (d.change_notices ?? []).some((line) => line === HANDOUT_LINE || line === SKELETON_HANDOUT_LINE);

const tempDirs: string[] = [];
const folders: string[] = [];
afterEach(() => {
  while (tempDirs.length) cleanupTestProject(tempDirs.pop());
  while (folders.length) rmSync(folders.pop() as string, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

type Directive = Record<string, unknown> & {
  kind?: string;
  ask_type?: string;
  stage?: string;
  unit?: string;
  question?: string;
  choices?: Array<{ label: string; detail?: string; command?: string }>;
  change_notices?: string[];
  numbered_prose_question?: string;
  message?: string;
};

interface Shape {
  /**
   * Where the cursor stands: just entered Functional Design, Delivery Planning
   * in progress, or Units Generation finished with Code Generation next.
   */
  at?: "functional-design" | "delivery-planning" | "after-units";
  iteration?: "unit-major" | "stage-major";
  execution?: "serial" | "swarm";
  ownership?: "solo" | "team";
  /** The walking skeleton's stance, or null when the first step still has to settle it. */
  stance?: string | null;
}

// The Stage Progress separator the state file uses.
const D = String.fromCharCode(0x2014);

// A feature plan that has just entered Construction (the approval moved the
// cursor onto Functional Design and nothing is built), or a composed-shape plan
// whose Units Generation is finished with Code Generation next.
function stateFile(shape: Shape): string {
  const runtime = [
    "- **Revision Count**: 0",
    ...(shape.stance === null ? [] : [`- **Skeleton Stance**: ${shape.stance ?? "off"}`]),
    "- **Construction Checkpoints**: enabled",
    `- **Construction Iteration**: ${shape.iteration ?? "unit-major"}`,
    `- **Construction Execution**: ${shape.execution ?? "serial"}`,
    ...(shape.ownership ? [`- **Unit Ownership**: ${shape.ownership}`] : []),
  ].join("\n");
  if (shape.at === "after-units") {
    return `# AI-DLC State Tracking

## Project Information
- **Project**: staffing question test
- **Project Type**: Greenfield
- **Scope**: classic
- **State Version**: 8

## Runtime State
${runtime}

## Scope Configuration
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### INCEPTION PHASE
- [x] requirements-analysis ${D} EXECUTE
- [x] units-generation ${D} EXECUTE
- [S] contract-design ${D} SKIP
- [S] delivery-planning ${D} SKIP

### CONSTRUCTION PHASE
- [ ] functional-design ${D} SKIP
- [ ] nfr-requirements ${D} SKIP
- [ ] nfr-design ${D} SKIP
- [ ] infrastructure-design ${D} SKIP
- [ ] code-generation ${D} EXECUTE
- [ ] build-and-test ${D} EXECUTE

## Current Status
- **Lifecycle Phase**: INCEPTION
- **Current Stage**: units-generation
- **Status**: Running
`;
  }
  const feature = `# AI-DLC State Tracking

## Project Information
- **Project**: staffing question test
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8

## Runtime State
${runtime}

## Scope Configuration
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### INCEPTION PHASE
- [x] units-generation ${D} EXECUTE
- [x] delivery-planning ${D} EXECUTE

### CONSTRUCTION PHASE
- [-] functional-design ${D} EXECUTE
- [ ] nfr-requirements ${D} EXECUTE
- [ ] nfr-design ${D} EXECUTE
- [ ] infrastructure-design ${D} EXECUTE
- [ ] code-generation ${D} EXECUTE
- [ ] build-and-test ${D} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`;
  if (shape.at !== "delivery-planning") return feature;
  return feature
    .replace(/^- \[x\] delivery-planning /m, "- [-] delivery-planning ")
    .replace(/^- \[-\] functional-design /m, "- [ ] functional-design ")
    .replace("- **Lifecycle Phase**: CONSTRUCTION", "- **Lifecycle Phase**: INCEPTION")
    .replace("- **Current Stage**: functional-design", "- **Current Stage**: delivery-planning");
}

function project(shape: Shape = {}, units = ["alpha", "beta"]): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  writeFileSync(seededStateFile(proj), stateFile(shape));
  seedBoltDag(proj, units);
  return proj;
}

function next(proj: string, args: string[] = [], env: NodeJS.ProcessEnv = ENV): Directive {
  const result = runOrchestrateNext(ORCH, proj, args, { env });
  if (!result.directive) throw new Error(`next failed: ${result.status}\n${result.stdout}\n${result.stderr}`);
  return result.directive as Directive;
}

function runState(proj: string, args: string[], env: NodeJS.ProcessEnv = ENV): { rc: number; out: string; json: Record<string, unknown> | null } {
  const result = spawnSync(BUN, [STATE, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse((result.stdout ?? "").trim()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, json };
}

// The command a choice carries, run as the agent runs it: this install's state
// tool with the same arguments.
function pick(proj: string, ask: Directive, label: string, env: NodeJS.ProcessEnv = ENV) {
  const choice = ask.choices?.find((c) => c.label === label);
  expect(choice?.command, JSON.stringify(ask)).toBeDefined();
  const m = /aidlc-state\.ts (.+)$/.exec(String(choice?.command));
  expect(m, String(choice?.command)).not.toBeNull();
  return runState(proj, m![1].split(" "), env);
}

const state = (proj: string) => readFileSync(seededStateFile(proj), "utf-8");
const field = (content: string, name: string) => new RegExp(`^- \\*\\*${name}\\*\\*: ?(.*)$`, "m").exec(content)?.[1]?.trim();
const events = (proj: string, name: string) => readAuditShardEvents(proj).filter((row) => row.event === name);
const isStaffingAsk = (d: Directive) => d.kind === "ask" && d.ask_type === "construction-staffing";

// The person's turn through the prompt hook, as the host runs it; returns the
// id the hook tells the agent their message is on record as.
function personSays(proj: string, prompt: string, session: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_UNATTENDED;
  const result = spawnSync(BUN, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
    env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return /on record as ([0-9a-f]+):/.exec(result.stdout ?? "")?.[1] ?? "";
}

// The setter an Inception step hands the agent for the person's own words,
// with the id of their message, as the agent runs it.
function setterFor(step: Directive, value: "solo" | "team", id: string): string[] {
  const note = String(step.board_note ?? "");
  const m = new RegExp(`\`[^\`]*aidlc-state\\.ts (set-unit-ownership ${value} --message) <id>\``).exec(note);
  expect(m, JSON.stringify(step)).not.toBeNull();
  expect(id).not.toBe("");
  return [...m![1].split(" "), id];
}

// Delivery Planning written, put to the person and approved.
function approveDeliveryPlanning(proj: string): void {
  const dir = join(seededRecordDir(proj), "inception", "delivery-planning");
  mkdirSync(dir, { recursive: true });
  for (const name of ["bolt-plan.md", "team-allocation.md", "risk-and-sequencing-rationale.md", "external-dependency-map.md",
    "delivery-planning-questions.md"]) writeFileSync(join(dir, name), `# ${name}\n\nPlanned.\n`);
  for (const result of ["awaiting-approval", "approved"]) {
    const args = ["report", "--stage", "delivery-planning", "--result", result, ...(result === "approved" ? ["--user-input", "Approve"] : [])];
    const ran = spawnSync(BUN, [ORCH, ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: CHAT,
    });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
  }
}

test.each([
  ["different order", ["a", "c", "b"], "unit-major", true],
  ["matching order", ["a", "b", "c"], "unit-major", false],
  ["unknown Unit", ["a", "c", "other"], "unit-major", false],
  ["stage-major", ["a", "c", "b"], "stage-major", false],
] as const)("Delivery Planning gate reports a Bolt order mismatch only when comparable: %s", (_, planned, iteration, warns) => {
  const proj = project({ at: "delivery-planning", iteration, ownership: "solo" }, ["a", "b", "c"]);
  const unitsDir = join(seededRecordDir(proj), "inception", "units-generation");
  mkdirSync(unitsDir, { recursive: true });
  writeFileSync(join(unitsDir, "unit-of-work-dependency.md"), [
    "```yaml", "units:", "  - name: a", "    depends_on: []", "  - name: b",
    "    depends_on: [a]", "  - name: c", "    depends_on: [a]", "```", "",
  ].join("\n"));
  const dir = join(seededRecordDir(proj), "inception", "delivery-planning");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bolt-plan.md"), [
    "# Bolt plan", "", "| Bolt | Units |", "| --- | --- |",
    ...planned.map((unit, i) => `| ${i + 1} | ${unit} |`), "",
  ].join("\n"));
  const result = spawnSync(BUN, [ORCH, "report", "--stage", "delivery-planning", "--result", "awaiting-approval", "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: ENV,
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  const gate = JSON.parse(result.stdout.trim());
  expect(gate.kind, result.stdout).toBe("print");
  const line = "The Bolt plan puts c before b, but Construction builds b before c";
  expect(String(gate.narration).includes(line)).toBe(warns);
  const resumed = runOrchestrateNext(ORCH, proj, [], { env: ENV });
  expect(resumed.directive?.gate_only, resumed.out).toBe(true);
  expect(String(resumed.directive?.narration).includes(line)).toBe(warns);
});

describe("who builds the Units is asked once as Inception ends", () => {
  test("the first step into Construction with two Units and nobody asked is the question", () => {
    const proj = project();
    const ask = next(proj);
    expect(isStaffingAsk(ask), JSON.stringify(ask)).toBe(true);
    expect(ask.response_route).toBe("command");
    expect(ask.question).toBe(QUESTION);
    expect(ask.choices?.map((c) => c.label)).toEqual(["Just me", "Several teams or people"]);
    expect(String(ask.choices?.[0].command)).toEndWith("aidlc-state.ts set-unit-ownership solo");
    expect(String(ask.choices?.[1].command)).toEndWith("aidlc-state.ts set-unit-ownership team");
    expect(String(ask.choices?.[1].detail)).toContain("approve it after every stage, or once at the end of the Unit");
    expect(String(ask.board_note), JSON.stringify(ask)).toContain(STAFFING_RHYTHM_NOTE);
    expect(ask.numbered_prose_question).toContain("1. **Just me**");
    expect(ask.numbered_prose_question).toContain("2. **Several teams or people**");
    expect(field(state(proj), "Unit Ownership")).toBeUndefined();
    expect(events(proj, "UNIT_OWNERSHIP_SET")).toEqual([]);
  });

  test("a plan without Delivery Planning asks at the same place: Units Generation done, Code Generation next", () => {
    const proj = project({ at: "after-units" });
    const ask = next(proj);
    expect(isStaffingAsk(ask), JSON.stringify(ask)).toBe(true);
    expect(ask.question).toBe(QUESTION);
  });

  test("a jump into Construction with nobody asked meets the same one question", () => {
    const proj = project({ at: "after-units" });
    // The `next` that makes the jump returns the step it lands on: the question,
    // with the jump's own line.
    const jump = next(proj, ["--stage", "code-generation"]);
    expect(isStaffingAsk(jump), JSON.stringify(jump)).toBe(true);
    expect(jump.change_notices).toContain("Moved to Code Generation. You can go back to Units Generation any time.");
    expect(isStaffingAsk(next(proj))).toBe(true);
  });

  test("one Unit is never asked", () => {
    const proj = project({}, ["alpha"]);
    const d = next(proj);
    expect(d.kind).toBe("run-stage");
    expect(d.stage).toBe("functional-design");
  });

  test("Construction already under way is never asked (work in flight on an upgrade)", () => {
    const proj = project();
    const dir = join(seededRecordDir(proj), "construction", "alpha", "functional-design");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "entities.md"), "# entities for alpha\n");
    expect(next(proj).kind).toBe("run-stage");
  });

  test("Just me records solo and nothing else; a resume and a clone are not asked again", () => {
    const proj = project();
    const before = state(proj);
    const ran = pick(proj, next(proj), "Just me");
    expect(ran.rc, ran.out).toBe(0);
    const after = state(proj);
    expect(field(after, "Unit Ownership")).toBe("solo");
    const lines = (content: string) =>
      content.split("\n").filter((line) => line.trim() !== "" && !/^- \*\*(Last Updated|Unit Ownership)\*\*:/.test(line));
    expect(lines(after)).toEqual(lines(before));
    expect(events(proj, "UNIT_OWNERSHIP_SET").length).toBe(1);
    const first = next(proj);
    expect(first.kind, JSON.stringify(first)).toBe("run-stage");
    expect(first.stage).toBe("functional-design");
    expect(saysHandout(first)).toBe(false);
    expect(next(proj).kind).toBe("run-stage");
    const clone = createTestProject();
    tempDirs.push(clone);
    cpSync(join(proj, "aidlc"), join(clone, "aidlc"), { recursive: true });
    expect(next(clone).kind).toBe("run-stage");
  });

  test("Several teams or people records team on a one-Unit-at-a-time plan and says how approvals go", () => {
    const proj = project();
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Unit Ownership")).toBe("team");
    expect(field(state(proj), "Unit Gate Rhythm")).toBeUndefined();
    expect(ran.out).not.toContain("set-unit-gate-rhythm");
    const step = next(proj, [], CHAT);
    expect(isStaffingAsk(step)).toBe(false);
    expect(step.kind, JSON.stringify(step)).not.toBe("ask");
    expect(step.change_notices ?? [], JSON.stringify(step)).toContain(APPROVALS_LINE);
    expect(String(step.change_notices_note), JSON.stringify(step)).toContain(RHYTHM_NOTE);
    expect(next(proj, [], CHAT).change_notices ?? []).not.toContain(APPROVALS_LINE);
  });

  // The offer is said as a line here, once in each chat it reaches, and the
  // commands for its two answers ride the same step, on its last part too.
  test("the step that says how approvals go hands the agent both answers' commands, in a second chat too, and the answer through it is recorded once", () => {
    const proj = project();
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    const other = chat("01995000-7a11-7000-8000-000000001396");
    const steps = [CHAT, other].map((env) => next(proj, [], env));
    for (const step of steps) {
      expect(step.change_notices ?? [], JSON.stringify(step)).toContain(APPROVALS_LINE);
      expect(String(step.change_notices_note), JSON.stringify(step)).toContain(RHYTHM_NOTE);
    }
    const set = runState(proj, unitEndCommand(steps[1].change_notices_note), other);
    expect(set.rc, set.out).toBe(0);
    expect(field(state(proj), "Unit Gate Rhythm")).toBe("unit-end");
    expect(events(proj, "UNIT_GATE_RHYTHM_SET")).toHaveLength(1);
    for (const env of [CHAT, other, chat("01995000-7a11-7000-8000-000000001397")]) {
      const after = next(proj, [], env);
      expect(after.change_notices ?? [], JSON.stringify(after)).not.toContain(APPROVALS_LINE);
      expect(String(after.change_notices_note ?? "")).not.toContain("set-unit-gate-rhythm");
    }
  });

  // #3363: nothing said how Units reach the teams, and this checkout went on
  // to build the first one. The walk is as it was; the step says so, once.
  test("Several teams or people says once how a team takes a Unit, while none has", () => {
    const proj = project();
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    const step = next(proj, [], CHAT);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.unit).toBe("alpha");
    expect(step.change_notices ?? [], JSON.stringify(step)).toContain(HANDOUT_LINE);
    expect(step.change_notices ?? []).toContain(APPROVALS_LINE);
    expect(saysHandout(next(proj, [], CHAT))).toBe(false);
  });

  test("with a walking skeleton, the line says it is built here first", () => {
    const proj = project({ stance: "on" });
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    const step = next(proj, [], CHAT);
    expect(step.unit, JSON.stringify(step)).toBe("alpha");
    expect(step.change_notices ?? [], JSON.stringify(step)).toContain(SKELETON_HANDOUT_LINE);
    expect(step.change_notices ?? []).not.toContain(HANDOUT_LINE);
  });

  test("the approvals picked with Several teams or people in one turn still hear how a team takes a Unit", () => {
    const proj = project();
    // The second choice invites the answer with the pick: the question's own
    // note hands its command, run after the choice's.
    const ask = next(proj, [], CHAT);
    const ran = pick(proj, ask, "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    const rhythm = runState(proj, unitEndCommand(ask.board_note), CHAT);
    expect(rhythm.rc, rhythm.out).toBe(0);
    const step = next(proj, [], CHAT);
    expect(step.change_notices ?? [], JSON.stringify(step)).toContain(HANDOUT_LINE);
    expect(step.change_notices ?? []).not.toContain(APPROVALS_LINE);
  });

  test("a clone that took part hears none of it", () => {
    const proj = project();
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    writeFileSync(unitParticipantPath(proj), "participant\n");
    const step = next(proj, [], CHAT);
    expect(saysHandout(step), JSON.stringify(step)).toBe(false);
    expect(step.change_notices ?? []).not.toContain(APPROVALS_LINE);
  });

  // Seen live on Claude Code: the line rode the step that settles the walking
  // skeleton's stance, which the agent passes through without speaking.
  test("a line waits past the skeleton step the agent passes through", () => {
    const proj = project({ stance: null });
    const ran = pick(proj, next(proj, [], CHAT), "Several teams or people", CHAT);
    expect(ran.rc, ran.out).toBe(0);
    const settle = next(proj, [], CHAT);
    expect(settle.gate, JSON.stringify(settle)).toBe("unresolved");
    expect(settle.change_notices ?? []).not.toContain(APPROVALS_LINE);
    // With learnings on, that step's diary is already written: nothing of a
    // Unit is built yet, so the line still waits for the next step.
    const diary = join(seededRecordDir(proj), "construction", "functional-design");
    mkdirSync(diary, { recursive: true });
    writeFileSync(join(diary, "memory.md"), "# Functional Design diary\n");
    const report = spawnSync(BUN, [ORCH, "report", "--skeleton-stance", "off", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: CHAT,
    });
    expect(report.status, `${report.stdout}${report.stderr}`).toBe(0);
    const work = next(proj, [], CHAT);
    expect(work.change_notices ?? [], JSON.stringify(work)).toContain(APPROVALS_LINE);
  });

  test("Several teams or people on a stage-by-stage plan with parallel builds is one pick: the order switches with it", () => {
    const proj = project({ iteration: "stage-major", execution: "swarm" });
    const ask = next(proj);
    expect(isStaffingAsk(ask)).toBe(true);
    expect(String(ask.choices?.[1].detail)).toContain("one at a time");
    const ran = pick(proj, ask, "Several teams or people");
    expect(ran.rc, ran.out).toBe(0);
    const after = state(proj);
    expect(field(after, "Construction Execution")).toBe("serial");
    expect(field(after, "Construction Iteration")).toBe("unit-major");
    expect(field(after, "Unit Ownership")).toBe("team");
    expect(events(proj, "CONSTRUCTION_POLICY_SET").length).toBe(2);
    expect(ran.out).toContain("Construction now builds the Units one after another");
    expect(ran.out).toContain("Construction now builds one Unit at a time");
  });

  test("the switch with no person turn on record is refused before anything is written", () => {
    const proj = project({ iteration: "stage-major", execution: "swarm" });
    const before = state(proj);
    const env = testGuardEnvironment({ ...ENV }, "production");
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const ran = runState(proj, ["set-unit-ownership", "team"], env);
    expect(ran.rc).not.toBe(0);
    expect(ran.out).toContain("No message of the person's that asks to change");
    expect(state(proj)).toBe(before);
    expect(events(proj, "CONSTRUCTION_POLICY_SET")).toEqual([]);
    expect(events(proj, "UNIT_OWNERSHIP_SET")).toEqual([]);
  });

  test("shown, then the person speaks without picking: this session builds, said once, nothing recorded as theirs", () => {
    const proj = project();
    expect(isStaffingAsk(next(proj, [], CHAT))).toBe(true);
    personSays(proj, "what is a Unit again?", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const step = next(proj, [], CHAT);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.change_notices ?? []).toContain(DEFAULT_LINE);
    expect(field(state(proj), "Unit Ownership")).toBeUndefined();
    expect(events(proj, "UNIT_OWNERSHIP_SET")).toEqual([]);
    const again = next(proj, [], CHAT);
    expect(again.kind).toBe("run-stage");
    expect(again.change_notices ?? []).not.toContain(DEFAULT_LINE);
    appendAuditEntry("UNIT_STARTED", { Stage: "functional-design", Unit: "alpha", "Run floor": "unstarted#0" }, proj);
    expect(next(proj, [], chat("01995000-7a11-7000-8000-000000001396")).change_notices ?? []).not.toContain(DEFAULT_LINE);
  });

  test("shown, and the person has not spoken yet: it is still the open question", () => {
    const proj = project();
    expect(isStaffingAsk(next(proj))).toBe(true);
    expect(isStaffingAsk(next(proj))).toBe(true);
  });

  test("a read-only look at the next step does not count as showing it", () => {
    const proj = project();
    const probe = next(proj, [], { ...ENV, AIDLC_STOP_HOOK_PROBE: "1" });
    expect(isStaffingAsk(probe), JSON.stringify(probe)).toBe(true);
    appendAuditEntry("HUMAN_TURN", {}, proj);
    expect(isStaffingAsk(next(proj))).toBe(true);
  });

  test("work that spans several repos in a workspace not in git is not asked: one true line, once", () => {
    const proj = project();
    const registryPath = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8")) as Array<Record<string, unknown>>;
    registry[0].repos = ["api", "web"];
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    const step = next(proj, [], CHAT);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.change_notices ?? []).toContain(REPOS_LINE);
    expect(next(proj, [], CHAT).change_notices ?? []).not.toContain(REPOS_LINE);
    const before = state(proj);
    const teams = runState(proj, ["set-unit-ownership", "team"]);
    expect(teams.rc).not.toBe(0);
    expect(teams.out).toContain("This work spans 2 repos and this workspace is not a git repository, so this " +
      "session builds its Units: to leave them open for a person or a team to take, put the workspace in git first. Carry on with `/aidlc`.");
    expect(state(proj)).toBe(before);
  });

  // A project in apps/x of a bigger repository whose work records that
  // repository as its code: the workspace is in git, below its top, where
  // teams cannot take Units of work across repos yet.
  function inAFolder(path: "../.." | "." | null): { proj: string; top: string } {
    const top = mkdtempSync(join(tmpdir(), "aidlc-staffing-mono-"));
    folders.push(top);
    git(top, ["init", "-q", "-b", "main"]);
    const proj = join(top, "apps", "x");
    cpSync(project(), proj, { recursive: true, filter: (from) => !from.split(/[\\/]/).includes(".git") });
    if (path !== null) {
      const registryPath = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
      const registry = JSON.parse(readFileSync(registryPath, "utf-8")) as Array<Record<string, unknown>>;
      registry[0].repos = ["mono"];
      writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
      writeFileSync(join(proj, "aidlc", "repos.json"), `${JSON.stringify({ repos: [{ name: "mono", path }] }, null, 2)}\n`);
      // The repository as its people have it, the list committed with the record, so no offer to commit it comes first.
      git(top, ["add", "-A"]);
      git(top, ["-c", "user.name=Lead", "-c", "user.email=lead@example.invalid", "commit", "-q", "-m", "the project in apps/x"]);
    }
    return { proj, top: git(proj, ["rev-parse", "--show-toplevel"]) };
  }
  const folderLine = (top: string, units: string) =>
    `This project sits in apps/x of ${top}, not at the top of its git repository, so this session builds ${units}: ` +
    "to leave them open for a person or a team to take, start the work in a workspace of its own beside that repository, with repos.json " +
    "giving its path.";

  for (const path of ["../..", "."] as const) {
    test(`work whose code is the repository its folder sits in (at ${path}) is not asked: the folder's true line, once`, () => {
      const { proj, top } = inAFolder(path);
      const step = next(proj, [], CHAT);
      expect(step.kind, JSON.stringify(step)).toBe("run-stage");
      expect(step.change_notices ?? []).toContain(folderLine(top, "its 2 Units"));
      expect(JSON.stringify(step)).not.toContain("not a git repository");
      expect(next(proj, [], CHAT).change_notices ?? []).not.toContain(folderLine(top, "its 2 Units"));
      const before = state(proj);
      const teams = runState(proj, ["set-unit-ownership", "team"]);
      expect(teams.rc).not.toBe(0);
      expect(teams.out).toContain(`${folderLine(top, "its Units")} Carry on with \`/aidlc\`.`);
      expect(teams.out).not.toContain("not a git repository");
      expect(state(proj)).toBe(before);
    });
  }

  // Teams take each Unit in a clone of the project's repository, which a folder
  // below its top is not: the same true line whether or not the work records
  // its code, and whether or not the repository has a remote.
  for (const remote of [true, false]) {
  test(`a folder whose work records no repos, in a repository ${remote ? "on a remote" : "with no remote"}, is not asked either: the folder's true line, once`, () => {
    const { proj, top } = inAFolder(null);
    if (remote) {
      const host = mkdtempSync(join(tmpdir(), "aidlc-staffing-mono-host-"));
      folders.push(host);
      git(host, ["init", "-q", "--bare", "-b", "main"]);
      git(top, ["remote", "add", "origin", host]);
    }
    const step = next(proj, [], CHAT);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.change_notices ?? []).toContain(folderLine(top, "its 2 Units"));
    expect(next(proj, [], CHAT).change_notices ?? []).not.toContain(folderLine(top, "its 2 Units"));
    const before = state(proj);
    const teams = runState(proj, ["set-unit-ownership", "team"]);
    expect(teams.rc).not.toBe(0);
    expect(teams.out).toContain(`${folderLine(top, "its Units")} Carry on with \`/aidlc\`.`);
    expect(state(proj)).toBe(before);
  });
  }

  test("said before it is asked: the Inception step hands the setter, and the teams it records are not asked again", () => {
    const proj = project({ at: "delivery-planning" });
    const step = next(proj, [], CHAT);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.stage).toBe("delivery-planning");
    expect(step.board_note).toBe(WHO_BUILDS_NOTE);
    const id = personSays(proj, "Several teams.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const ran = runState(proj, setterFor(step, "team", id), CHAT);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Unit Ownership")).toBe("team");
    expect(events(proj, "UNIT_OWNERSHIP_SET").length).toBe(1);
    // A change of mind later in Inception still has the setter.
    expect(next(proj, [], CHAT).board_note).toBe(WHO_BUILDS_CHANGE_NOTE);
    approveDeliveryPlanning(proj);
    const after = next(proj, [], CHAT);
    expect(isStaffingAsk(after), JSON.stringify(after)).toBe(false);
    expect(after.kind).toBe("run-stage");
    expect(after.stage).toBe("functional-design");
    expect(after.unit).toBe("alpha");
    expect(after.change_notices ?? []).toContain(APPROVALS_LINE);
    expect(after.change_notices ?? []).toContain(HANDOUT_LINE);
    expect(events(proj, "UNIT_OWNERSHIP_SET").length).toBe(1);
  });

  test("Just me said before it is asked: solo recorded from their message, and Construction starts with no question", () => {
    const proj = project({ at: "delivery-planning" });
    const step = next(proj, [], CHAT);
    const id = personSays(proj, "I'll build them all here myself.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const ran = runState(proj, setterFor(step, "solo", id), CHAT);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Unit Ownership")).toBe("solo");
    approveDeliveryPlanning(proj);
    const after = next(proj, [], CHAT);
    expect(isStaffingAsk(after), JSON.stringify(after)).toBe(false);
    expect(after.stage).toBe("functional-design");
    expect(after.change_notices ?? []).not.toContain(DEFAULT_LINE);
    expect(saysHandout(after)).toBe(false);
  });

  test("the setter handed in Inception, with the guards on, switches a stage-by-stage plan with parallel builds and says so", () => {
    const proj = project({ at: "delivery-planning", iteration: "stage-major", execution: "swarm" });
    const step = next(proj, [], CHAT);
    const env = testGuardEnvironment({ ...CHAT }, "production");
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const id = personSays(proj, "Several teams, one each.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const ran = runState(proj, setterFor(step, "team", id), env);
    expect(ran.rc, ran.out).toBe(0);
    const after = state(proj);
    expect(field(after, "Unit Ownership")).toBe("team");
    expect(field(after, "Construction Iteration")).toBe("unit-major");
    expect(field(after, "Construction Execution")).toBe("serial");
    expect(events(proj, "CONSTRUCTION_POLICY_SET").length).toBe(2);
    expect(ran.out).toContain("Construction now builds the Units one after another");
    expect(ran.out).toContain("Construction now builds one Unit at a time");
  });

  test("an Inception step with one Unit hands no setter; with who builds recorded it hands the setter for a change of mind", () => {
    const one = next(project({ at: "delivery-planning" }, ["alpha"]), [], CHAT);
    expect(one.kind, JSON.stringify(one)).toBe("run-stage");
    expect(JSON.stringify(one)).not.toContain("set-unit-ownership");
    const proj = project({ at: "delivery-planning", ownership: "solo" });
    const step = next(proj, [], CHAT);
    expect(step.board_note, JSON.stringify(step)).toBe(WHO_BUILDS_CHANGE_NOTE);
    const id = personSays(proj, "Actually several teams will build these.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const ran = runState(proj, setterFor(step, "team", id), CHAT);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Unit Ownership")).toBe("team");
  });

  test("passed over: the Construction steps hand the setter until a Unit's work starts, and several teams said then is recorded", () => {
    const proj = project();
    expect(isStaffingAsk(next(proj, [], CHAT))).toBe(true);
    personSays(proj, "what is a Unit again?", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const step = next(proj, [], CHAT);
    expect(step.change_notices ?? [], JSON.stringify(step)).toContain(DEFAULT_LINE);
    expect(step.board_note).toBe(WHO_BUILDS_CHANGE_NOTE);
    expect(next(proj, [], CHAT).board_note).toBe(WHO_BUILDS_CHANGE_NOTE);
    const id = personSays(proj, "Several teams, then.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const ran = runState(proj, setterFor(step, "team", id), CHAT);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Unit Ownership")).toBe("team");
    const after = next(proj, [], CHAT);
    expect(isStaffingAsk(after)).toBe(false);
    expect(after.change_notices ?? []).toContain(HANDOUT_LINE);
    expect(JSON.stringify(after)).not.toContain("set-unit-ownership solo");
    // Once a Unit's work starts the pick stays, and no step hands the setter.
    const started = project();
    expect(isStaffingAsk(next(started, [], CHAT))).toBe(true);
    personSays(started, "what is a Unit again?", String(CHAT.AIDLC_SESSION_OVERRIDE));
    expect(next(started, [], CHAT).board_note).toBe(WHO_BUILDS_CHANGE_NOTE);
    appendAuditEntry("UNIT_STARTED", { Stage: "functional-design", Unit: "alpha", "Run floor": "unstarted#0" }, started);
    expect(JSON.stringify(next(started, [], CHAT))).not.toContain("set-unit-ownership");
  });

  test("passed over on a stage-by-stage plan with parallel builds: the setter from the Construction step, guards on, takes the person's message for the switch", () => {
    const proj = project({ iteration: "stage-major", execution: "swarm" });
    expect(isStaffingAsk(next(proj, [], CHAT))).toBe(true);
    personSays(proj, "what is a Unit again?", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const step = next(proj, [], CHAT);
    expect(step.board_note, JSON.stringify(step)).toBe(WHO_BUILDS_CHANGE_NOTE);
    const id = personSays(proj, "Several teams, one Unit each.", String(CHAT.AIDLC_SESSION_OVERRIDE));
    const env = testGuardEnvironment({ ...CHAT }, "production");
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const ran = runState(proj, setterFor(step, "team", id), env);
    expect(ran.rc, ran.out).toBe(0);
    expect(field(state(proj), "Construction Iteration")).toBe("unit-major");
    expect(field(state(proj), "Construction Execution")).toBe("serial");
    expect(ran.out).toContain("Construction now builds the Units one after another");
  });

  test("Delivery Planning no longer carries the question in prose", () => {
    const text = readFileSync(STAGE_FILE, "utf-8");
    expect(text).not.toContain("Construction staffing");
    expect(text).not.toContain("Team check-in rhythm");
  });

  // #3362: with Team Formation skipped (mvp, classic), Delivery Planning had
  // team-allocation.md state that the AI developer builds every Bolt, and the
  // person then approved a file that presented as settled the very thing the
  // engine asks next. The stage plans the mob per Bolt; the engine's question
  // is the one owner of who builds the Units.
  test("Delivery Planning plans the mob per Bolt and leaves who builds the Units to the engine's question", () => {
    const text = readFileSync(STAGE_FILE, "utf-8");
    expect(text).not.toContain("states that all Bolts are executed by");
    expect(text).not.toContain("default to aidlc-developer-agent for all Bolts");
    const allocation = text.split("\n").find((line) => line.startsWith("- `team-allocation.md`"));
    expect(allocation).toBeDefined();
    const ownsBolt = text.split("\n").find((line) => line.includes("Which mob is planned to build this Bolt?"));
    expect(ownsBolt).toBeDefined();
    expect(ownsBolt).toContain("Who builds the Units is not this stage's question");
  });
});
